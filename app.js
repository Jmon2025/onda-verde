import * as L from './vendor/leaflet.js';
import { defaultScale, relevant, MIN_PASSES } from './core.js';
import { Camera, Detector } from './camera.js';
import { DriveSession } from './session.js';
import { IdbStore, exportData, importData } from './store.js';

const $ = id => document.getElementById(id);
const isPad = /iPad/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
// Ángulo de la cámara principal en vídeo, aproximado; la calibración por GPS lo corrige.
const FOV = isPad ? 62 : 70;
const COLORS = { red: 'Rojo', amber: 'Ámbar', green: 'Verde' };

// ---------- Ajustes ----------
const settings = { limit: 50, voice: true, camera: '', scales: [], safety: false, ...read('settings', {}) };
function read(k, d) { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } }
function save() { try { localStorage.setItem('settings', JSON.stringify(settings)); } catch { /* modo privado */ } }
const scale = {
  get() {
    const base = defaultScale(FOV), s = [...settings.scales].sort((a, b) => a - b);
    return s.length < 3 ? base : s[s.length >> 1];
  },
  add(k) {
    const base = defaultScale(FOV);
    if (k < base * 0.6 || k > base * 1.6) return;
    settings.scales = [...settings.scales, k].slice(-25);
    save();
  },
};

// ---------- Mensajes ----------
function ask(text, { yes = 'Vale', no } = {}) {
  $('messageText').textContent = text;
  $('messageYes').textContent = yes;
  $('messageNo').hidden = !no;
  $('message').showModal();
  return new Promise(ok => {
    const close = v => () => { $('message').close(); ok(v); };
    $('messageYes').onclick = close(true);
    $('messageNo').onclick = $('message').oncancel = close(false);
  });
}

// ---------- Cálculo del ciclo en segundo plano ----------
const cycleWorker = new Worker(new URL('./cycle-worker.js', import.meta.url), { type: 'module' });
const jobs = new Map();
let jobId = 0;
cycleWorker.onmessage = ({ data }) => { jobs.get(data.id)?.(data.model); jobs.delete(data.id); };
const fit = samples => new Promise(ok => { jobs.set(++jobId, ok); cycleWorker.postMessage({ id: jobId, samples }); });

// ---------- Voz ----------
function speak(text) {
  if (!('speechSynthesis' in window)) return;
  const u = new SpeechSynthesisUtterance(text);
  u.lang = 'es-ES';
  u.voice = speechSynthesis.getVoices().find(v => v.lang === 'es-ES') ?? null;
  speechSynthesis.cancel();
  speechSynthesis.speak(u);
}

// ---------- Detector y descarga ----------
const detector = new Detector(), camera = new Camera($('video'), detector);
const FILES = navigator.gpu
  ? ['vendor/ort.webgpu.min.mjs', 'vendor/ort-wasm-simd-threaded.asyncify.mjs', 'vendor/ort-wasm-simd-threaded.asyncify.wasm', 'models/lights-s.onnx', 'models/selftest.json']
  : ['vendor/ort.wasm.min.mjs', 'vendor/ort-wasm-simd-threaded.mjs', 'vendor/ort-wasm-simd-threaded.wasm', 'models/lights-n.onnx', 'models/selftest.json'];
const MB = navigator.gpu ? 48 : 20;
let preparing = null;

function prepare() {
  return preparing ??= (async () => {
    $('download').hidden = true;
    let bytes = 0;
    for (const f of FILES) {
      const r = await fetch(f);
      if (!r.ok) throw new Error(`Falta ${f} en el servidor.`);
      for (const reader = r.body.getReader(); ;) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.length;
        status(`Cargando detector… ${Math.min(99, Math.round(bytes / MB / 1e4))} %`);
      }
    }
    status('Iniciando detector…');
    await detector.prepare();
    localStorage.setItem('ready', '1');
    status(`Detector listo · ${detector.engine === 'webgpu' ? 'GPU' : 'procesador, alcance reducido'} · ${detector.ms} ms`);
  })().catch(e => { preparing = null; $('download').hidden = false; status(''); throw e; });
}
function status(t) { $('engine').textContent = t; $('caption').textContent = $('drive').hidden ? $('caption').textContent : t; }

// ---------- Viaje ----------
let store, session, trip = null, lock = null;

async function start() {
  if (trip) return;
  // La voz y los permisos tienen que pedirse dentro del toque del usuario.
  if (settings.voice) speak('Viaje iniciado.');
  const t = trip = { live: true, started: Date.now() };
  session = new DriveSession({ store, fit, speak, settings, scale });
  openDrive(true);
  try {
    if (!window.isSecureContext || !navigator.mediaDevices) throw new Error('La cámara solo funciona si la página se abre con https.');
    t.watch = navigator.geolocation.watchPosition(
      p => session.position({ lat: p.coords.latitude, lon: p.coords.longitude, speed: p.coords.speed, heading: p.coords.heading, accuracy: p.coords.accuracy }, Date.now()),
      e => { if (e.code === 1) fail(t, new Error('Permite la ubicación precisa: Ajustes › Privacidad › Localización › Sitios web de Safari.')); },
      { enableHighAccuracy: true, maximumAge: 0 });
    await camera.start(settings.camera);
    await Promise.all([session.load(), prepare()]);
    if (!t.live) return;
    listCameras();
    wake();
    camera.run(() => FOV, (r, s) => { if (s) session.sighting(s); drawBoxes(r); });
    t.timer = setInterval(async () => {
      try { await session.tick(Date.now()); } catch (e) { return fail(t, e); }
      if (!t.live) return;
      render();
      watchdog(t);
    }, 1000);
  } catch (e) { fail(t, e); }
}

const NAMES = { NotAllowedError: 'Permite la cámara: Ajustes › Apps › Safari › Cámara.', NotFoundError: 'No se encuentra la cámara trasera.', NotReadableError: 'Otra app está usando la cámara.' };
async function fail(t, e) {
  if (!t.live) return;
  await stop();
  ask(NAMES[e.name] ?? e.message);
}

async function watchdog(t) {
  if (document.hidden || t.fixing) return;
  if (!camera.live || camera.failures > 15) {
    t.fixing = true;
    try {
      if (camera.failures > 15) await detector.prepare('wasm'); // la GPU ha dejado de responder
      camera.failures = 0;
      await camera.start(settings.camera);
      if (t.live) camera.run(() => FOV, (r, s) => { if (s) session.sighting(s); drawBoxes(r); });
      else camera.stop();
    } catch (e) { fail(t, e); }
    t.fixing = false;
  }
}

async function wake() { try { lock = await navigator.wakeLock?.request('screen'); } catch { /* sin batería, etc. */ } }
document.addEventListener('visibilitychange', () => { if (!document.hidden && trip) { wake(); $('video').play().catch(() => {}); } });

async function stop() {
  const t = trip;
  if (!t?.live) return;
  t.live = false;
  trip = null;
  clearInterval(t.timer);
  if (t.watch !== undefined) navigator.geolocation.clearWatch(t.watch);
  camera.stop();
  lock?.release().catch(() => {});
  try { if (!t.demo) await session.stop(); } catch (e) { ask(e.message); }
  $('drive').hidden = true;
  refresh();
}

async function demo() {
  const t = trip = { live: true, demo: true };
  const { demoStore, DemoCar } = await import('./demo.js');
  if (settings.voice) speak('Demostración.');
  openDrive(false);
  session = new DriveSession({ store: await demoStore(), fit, speak, settings: { ...settings, limit: 50 }, scale: { get: () => 0.65, add() {} } });
  await session.load();
  const car = new DemoCar();
  let running = false;
  t.timer = setInterval(async () => {
    if (running) return;
    running = true;
    const more = await car.step(session, Date.now());
    running = false;
    if (!t.live) return;
    render();
    if (!more) stop();
  }, 1000);
}

function openDrive(withCamera) {
  $('drive').hidden = false;
  $('preview').hidden = !withCamera;
  $('preview').classList.remove('moving');
  Object.assign($('advice').dataset, { type: '' });
  $('big').textContent = ''; $('caption').textContent = 'Preparando…';
  $('seen').textContent = $('distance').textContent = ''; $('speed').textContent = '0';
  delete $('seen').dataset.color;
}

function render() {
  const { advice, next, seen, gps, speed } = session, kmh = Math.round(speed * 3.6);
  $('speed').textContent = gps ? kmh : '–';
  if (seen) $('seen').dataset.color = seen; else delete $('seen').dataset.color;
  $('seen').textContent = seen ? COLORS[seen] : gps ? 'Sin semáforo a la vista' : 'Buscando GPS…';
  $('distance').textContent = next ? `${Math.round(next.distance / 10) * 10} m` : '';
  $('advice').dataset.type = advice.type;
  $('big').textContent = advice.kmh ?? (advice.type === 'coast' ? '↓' : '');
  $('caption').textContent = {
    hold: 'Mantén: llegas en verde', adjust: 'Para llegar en verde', coast: 'Rojo previsto: levanta el pie',
    learning: gps ? (next ? 'Aprendiendo este semáforo' : '') : trip?.started && Date.now() - trip.started > 30000 ? 'Sin GPS preciso. Un iPad solo Wi-Fi no lo tiene.' : 'El rumbo aparece al empezar a moverte',
  }[advice.type];
  $('preview').classList.toggle('moving', gps && speed > 1);
  const wide = innerWidth >= 1000;
  if ($('drive').classList.toggle('map', wide)) driveMap();
}

const overlay = $('overlay').getContext('2d');
function drawBoxes(r) {
  $('diag').textContent = `${detector.engine === 'webgpu' ? 'GPU' : 'CPU'} · ${r.ms} ms · ${r.lights.length} a la vista`;
  if ($('preview').classList.contains('moving')) return;
  Object.assign($('overlay'), { width: r.width, height: r.height });
  overlay.lineWidth = r.width / 200;
  for (const l of r.lights) {
    overlay.strokeStyle = { red: '#ff5a4d', amber: '#ffb02e', green: '#34d27b' }[l.color] ?? '#ccc';
    overlay.strokeRect(l.x, l.y, l.w, l.h);
  }
}

async function listCameras() {
  const list = (await navigator.mediaDevices.enumerateDevices()).filter(d => d.kind === 'videoinput' && d.label);
  if (!list.length) return;
  $('camera').replaceChildren(new Option('Automática', ''), ...list.map(d => new Option(d.label, d.deviceId)));
  $('camera').value = settings.camera;
}

// ---------- Mapas ----------
const tiles = () => L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '© OpenStreetMap' });
const dot = (l, color) => L.circleMarker([l.lat, l.lon], { radius: 12, color: '#fff', weight: 2, fillColor: color, fillOpacity: 1 });
let map, group, dmap, dgroup;

function driveMap() {
  const c = session.lastPosition;
  if (!c) return;
  if (!dmap) { dmap = L.map($('driveMap'), { zoomControl: false }).setView([c.lat, c.lon], 17); tiles().addTo(dmap); dgroup = L.layerGroup().addTo(dmap); }
  dmap.invalidateSize();
  dmap.setView([c.lat, c.lon], 17, { animate: false });
  dgroup.clearLayers();
  session.lights.forEach(l => dot(l, l.id === session.next?.light.id ? '#34d27b' : '#7b8a83').addTo(dgroup));
  dot(c, '#3b8cff').addTo(dgroup);
}

async function showLights() {
  const lights = await store.lights();
  if (!map) { map = L.map($('map'), { attributionControl: false }).setView([40.4168, -3.7038], 6); L.control.attribution({ position: 'topright' }).addTo(map); tiles().addTo(map); group = L.featureGroup().addTo(map); }
  map.invalidateSize();
  group.clearLayers();
  lights.forEach(l => dot(l, l.passes >= MIN_PASSES ? '#34d27b' : '#ffb02e').on('click', () => detail(l)).addTo(group));
  if (lights.length) { map.fitBounds(group.getBounds().pad(0.2), { maxZoom: 17 }); $('detail').hidden = true; }
  else { $('detail').hidden = false; $('detail').textContent = 'Aún no hay semáforos. Aparecerán aquí según los detecte la cámara en tus viajes.'; }
}

async function detail(l) {
  const box = $('detail'), el = (t, p) => Object.assign(document.createElement(t), p);
  const m = await fit(relevant(await store.observations(l.id), Date.now()));
  const learned = m.passes < MIN_PASSES ? `Aprendiendo a esta hora: ${m.passes} de ${MIN_PASSES} pasadas.`
    : m.regularity < 0.8 ? 'No se aprecia un ciclo fijo: aquí no habrá consejos.'
      : m.confidence > 0.7 ? `Ciclo de ${m.cycle} s aprendido a esta hora.` : 'Tiene un ciclo, pero aún caben varias duraciones.';
  const select = el('select', {}), label = el('label', { textContent: 'Límite de la vía' });
  select.append(new Option(`General (${settings.limit})`, ''), ...[20, 30, 40, 50, 60, 70, 80].map(v => new Option(`${v} km/h`, v)));
  select.value = l.limit ?? '';
  select.onchange = () => { l.limit = select.value ? +select.value : null; store.putAll([l], []).catch(e => ask(e.message)); };
  label.append(select);
  const remove = el('button', { textContent: 'Borrar semáforo y sus datos', className: 'danger' });
  remove.onclick = async () => { if (await ask('¿Borrar este semáforo y lo aprendido de él?', { yes: 'Borrar', no: true })) { await store.deleteLight(l.id); showLights(); } };
  const close = el('button', { textContent: 'Cerrar' });
  close.onclick = () => { box.hidden = true; };
  box.replaceChildren(el('b', { textContent: `${l.passes} ${l.passes === 1 ? 'pasada' : 'pasadas'} en total` }), el('p', { textContent: learned, className: 'dim' }), label, remove, close);
  box.hidden = false;
}

// ---------- Inicio y ajustes ----------
async function refresh() {
  const n = (await store.lights()).length, s = await store.count();
  $('summary').textContent = `${n} ${n === 1 ? 'semáforo' : 'semáforos'} · ${s} segundos grabados`;
  $('scale').textContent = settings.scales.length < 3 ? `Distancias sin calibrar: se ajustan solas en los primeros viajes (${settings.scales.length} de 3).` : `Distancias calibradas con ${settings.scales.length} pasadas.`;
}

async function exportCopy() {
  const name = `onda-verde-${new Date().toLocaleDateString('sv')}.json`;
  const file = new File([JSON.stringify(await exportData(store))], name, { type: 'application/json' });
  if (navigator.canShare?.({ files: [file] })) {
    try { return await navigator.share({ files: [file] }); } catch (e) { if (e.name === 'AbortError') return; }
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(file); a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
}

document.querySelectorAll('nav button').forEach(b => {
  b.onclick = () => {
    document.querySelectorAll('nav button').forEach(x => x.toggleAttribute('aria-current', x === b));
    document.querySelectorAll('main > section').forEach(s => { s.hidden = s.id !== b.dataset.page; });
    if (b.dataset.page === 'lights') showLights();
  };
});
const guard = f => async () => { try { await f(); } catch (e) { ask(e.message); } };
$('start').onclick = start;
$('stop').onclick = stop;
$('demo').onclick = guard(demo);
$('download').onclick = guard(prepare);
$('testVoice').onclick = () => speak('A 42 por hora llegas en verde.');
$('limit').append(...[30, 40, 50, 60, 70, 80].map(v => new Option(`${v} km/h`, v)));
$('limit').value = settings.limit;
$('limit').onchange = e => { settings.limit = +e.target.value; save(); };
$('voice').checked = settings.voice;
$('voice').onchange = e => { settings.voice = e.target.checked; save(); };
$('camera').onchange = e => { settings.camera = e.target.value; settings.scales = []; save(); refresh(); };
$('resetScale').onclick = () => { settings.scales = []; save(); refresh(); };
$('export').onclick = guard(exportCopy);
$('import').onclick = () => $('file').click();
$('file').onchange = async e => {
  const f = e.target.files[0]; e.target.value = '';
  if (!f) return;
  try {
    let data; try { data = JSON.parse(await f.text()); } catch { throw new Error('El archivo no es una copia de Onda Verde.'); }
    await importData(store, data); await refresh(); ask('Copia unida a los datos de este dispositivo.');
  } catch (x) { ask(x.message); }
};
$('wipe').onclick = guard(async () => { if (await ask('¿Borrar todos los semáforos y viajes? No se puede deshacer.', { yes: 'Borrar todo', no: true })) { await store.clear(); refresh(); } });
$('accept').onclick = () => { settings.safety = true; save(); $('safety').close(); };
$('safety').oncancel = e => e.preventDefault();

const standalone = navigator.standalone || matchMedia('(display-mode: standalone)').matches;
$('install').hidden = !!standalone;
if (!settings.safety) $('safety').showModal();
navigator.serviceWorker?.register('sw.js').catch(() => {});
navigator.storage?.persist?.();
try { store = await IdbStore.open(); await refresh(); } catch (e) { $('start').disabled = true; ask(`No se pueden guardar datos: ${e.message}. ¿Estás en navegación privada?`); }
if (localStorage.getItem('ready')) prepare().catch(e => status(e.message));
else { $('download').hidden = false; $('download').textContent = `Descargar detector (${MB} MB, una vez)`; }
