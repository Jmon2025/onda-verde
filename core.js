// Motor de Onda Verde: funciones puras, sin navegador, para poder probarlas con Node.

const RAD = Math.PI / 180;
const R = 6371000;

// ---------- Geografía ----------
export const normalize = d => ((d % 360) + 360) % 360;
export const angleDiff = (a, b) => { const d = normalize(a - b); return d > 180 ? d - 360 : d; };

export function distance(a, b) {
  const dp = (b.lat - a.lat) * RAD, dl = (b.lon - a.lon) * RAD;
  const h = Math.sin(dp / 2) ** 2 + Math.cos(a.lat * RAD) * Math.cos(b.lat * RAD) * Math.sin(dl / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

export function bearing(a, b) {
  const dl = (b.lon - a.lon) * RAD, p1 = a.lat * RAD, p2 = b.lat * RAD;
  return normalize(Math.atan2(Math.sin(dl) * Math.cos(p2),
    Math.cos(p1) * Math.sin(p2) - Math.sin(p1) * Math.cos(p2) * Math.cos(dl)) / RAD);
}

export function move(c, meters, heading) {
  return {
    lat: c.lat + meters * Math.cos(heading * RAD) / R / RAD,
    lon: c.lon + meters * Math.sin(heading * RAD) / (R * Math.cos(c.lat * RAD)) / RAD,
  };
}

// ---------- Óptica ----------
/** Altura típica de una carcasa de tres focos (m). */
const HOUSING = 0.9;
/** Distancia focal en píxeles para el lado largo de la imagen. */
export const focalLength = (longSide, fov) => longSide / 2 / Math.tan(fov * RAD / 2);
/** Constante K tal que distancia = K / altura, con la altura como fracción del lado largo de la imagen. */
export const defaultScale = fov => HOUSING * focalLength(1, fov);

/**
 * Calibra K con el propio GPS: al acercarse, 1/altura baja en línea recta con los metros recorridos y
 * la pendiente es -1/K. Corrige a la vez el ángulo real de la cámara y el tamaño de los semáforos.
 */
export function calibrate(observations) {
  const o = observations.filter(x => x.speed > 3);
  if (o.length < 5) return null;
  const x = o.map(p => distance(o[0], p)), y = o.map(p => 1 / p.height);
  if (x.at(-1) < 25) return null;
  const n = o.length, mx = x.reduce((a, b) => a + b) / n, my = y.reduce((a, b) => a + b) / n;
  let sxy = 0, sxx = 0, syy = 0;
  for (let i = 0; i < n; i++) { sxy += (x[i] - mx) * (y[i] - my); sxx += (x[i] - mx) ** 2; syy += (y[i] - my) ** 2; }
  if (!sxx || !syy || sxy >= 0 || sxy * sxy / sxx / syy < 0.9) return null;
  return -sxx / sxy;
}

// ---------- Color ----------
/** Color del semáforo en un recorte RGBA: tono de los píxeles encendidos y su altura en la carcasa. */
export function classifyColor(px, w, h) {
  if (w < 3 || h < 6) return null;
  const vertical = h > 1.4 * w;
  const score = { red: 0, amber: 0, green: 0 }, center = { red: 0.2, amber: 0.5, green: 0.8 };
  let amberIn = 0, amberOut = 0;
  for (let y = 0; y < h; y++) {
    const fy = (y + 0.5) / h;
    for (let x = 0; x < w; x++) {
      const fx = (x + 0.5) / w;
      if (fx <= 0.12 || fx >= 0.88) continue; // bordes: suele ser fondo
      const i = (y * w + x) * 4, r = px[i] / 255, g = px[i + 1] / 255, b = px[i + 2] / 255;
      const v = Math.max(r, g, b), c = v - Math.min(r, g, b);
      if (v <= 0.45 || c / v <= 0.35) continue;
      let hue = v === r ? 60 * ((g - b) / c) : v === g ? 60 * ((b - r) / c + 2) : 60 * ((r - g) / c + 4);
      if (hue < 0) hue += 360;
      // Los LED verdes tiran a cian.
      const color = hue < 18 || hue >= 335 ? 'red' : hue < 62 ? 'amber' : hue >= 95 && hue < 200 ? 'green' : null;
      if (!color) continue;
      const s = v * c;
      score[color] += s * (vertical ? Math.exp(-(((fy - center[color]) / 0.25) ** 2)) : 1);
      if (color === 'amber') { if (fy > 1 / 3 && fy < 2 / 3) amberIn += s; else amberOut += s; }
    }
  }
  // Una carcasa pintada de amarillo da ámbar en toda la altura; un foco encendido, solo en el centro.
  if (vertical) { const e = amberIn - amberOut / 2; score.amber = e > 0.6 * amberIn ? e : 0; }
  const s = Object.entries(score).sort((a, b) => b[1] - a[1]);
  return s[0][1] > 0.008 * w * h && s[0][1] > 1.5 * s[1][1] ? s[0][0] : null;
}

// ---------- Pasadas ----------
const median = v => [...v].sort((a, b) => a - b)[v.length >> 1];

/** Reduce los fotogramas a una observación por segundo y las agrupa por acercamiento a un semáforo. */
export class PassTracker {
  current = null; #buffer = []; #last = null; #min = Infinity; #jumps = 0;

  /** sighting: {color, height, distance, offset} */
  add(s) { this.#buffer.push(s); }

  /** Una vez por segundo. car: {time, lat, lon, heading, speed} */
  tick(car) {
    const s = this.#consensus();
    this.#buffer = [];
    if (!s) {
      // Parado bajo el semáforo se deja de ver sin que la pasada haya terminado.
      if (this.current && distance(this.#last, car) > 40) return { observation: null, finished: this.finish() };
      return { observation: null, finished: null };
    }
    let finished = null;
    if (this.current) {
      const far = distance(this.#last, car) > 80;
      const jumped = s.distance > this.#min * 1.7 + 12; // ya miramos al siguiente semáforo
      this.#jumps = jumped ? this.#jumps + 1 : 0;
      if (far || this.#jumps >= 2) finished = this.finish();
      else if (jumped) return { observation: null, finished: null };
    }
    this.current ??= { id: crypto.randomUUID(), observations: [] };
    const observation = { id: `${this.current.id}-${car.time}`, pass: this.current.id, light: null, ...car, ...s };
    this.current.observations.push(observation);
    this.#min = Math.min(this.#min, s.distance);
    this.#last = car;
    return { observation, finished };
  }

  finish() {
    const c = this.current;
    this.current = this.#last = null; this.#min = Infinity; this.#jumps = 0;
    return c && c.observations.length >= 3 ? c : null;
  }

  #consensus() {
    const votes = {};
    for (const s of this.#buffer) if (s.color) votes[s.color] = (votes[s.color] ?? 0) + 1;
    const total = Object.values(votes).reduce((a, b) => a + b, 0);
    const best = Object.entries(votes).sort((a, b) => b[1] - a[1])[0];
    if (!best || best[1] < 2 || best[1] < 0.6 * total) return null;
    const m = k => median(this.#buffer.map(s => s[k]));
    return { color: best[0], height: m('height'), distance: m('distance'), offset: m('offset') };
  }
}

/** Posición y rumbo del semáforo a partir de una pasada; lo visto de cerca pesa mucho más. */
export function locate(observations) {
  const o = observations.filter(x => x.speed > 1.5);
  if (!o.some(x => x.distance < 60)) return null;
  let lat = 0, lon = 0, w = 0, hx = 0, hy = 0;
  for (const x of o) {
    if (x.distance >= 80) continue;
    const p = move(x, x.distance, x.heading + x.offset), k = 1 / Math.max(x.distance, 5) ** 2;
    lat += p.lat * k; lon += p.lon * k; w += k;
    hx += Math.cos(x.heading * RAD) * k; hy += Math.sin(x.heading * RAD) * k;
  }
  return { lat: lat / w, lon: lon / w, heading: normalize(Math.atan2(hy, hx) / RAD) };
}

export function matchLight(place, lights) {
  return lights.filter(l => Math.abs(angleDiff(l.heading, place.heading)) < 40 && distance(l, place) < 30)
    .sort((a, b) => distance(a, place) - distance(b, place))[0] ?? null;
}

export function refine(light, place) {
  const k = 1 / (Math.min(light.passes, 20) + 1);
  return {
    ...light, passes: light.passes + 1,
    lat: light.lat + (place.lat - light.lat) * k, lon: light.lon + (place.lon - light.lon) * k,
    heading: normalize(light.heading + angleDiff(place.heading, light.heading) * k),
  };
}

/** Siguiente semáforo conocido delante, en línea recta. */
export function nextLight(car, lights, max = 500) {
  let best = null;
  for (const light of lights) {
    const d = distance(car, light);
    if (d <= 8 || d >= max || Math.abs(angleDiff(light.heading, car.heading)) >= 35) continue;
    const off = Math.abs(angleDiff(bearing(car, light), car.heading));
    if (off >= 60 || d * Math.sin(off * RAD) >= Math.max(20, d * 0.3)) continue;
    if (!best || d < best.distance) best = { light, distance: d };
  }
  return best;
}

// ---------- Ciclo ----------
const startOfDay = ms => new Date(ms).setHours(0, 0, 0, 0);
const isWeekend = ms => [0, 6].includes(new Date(ms).getDay());
export const MIN_PASSES = 6;

/** Los planes cambian con la hora y el día: solo cuentan los datos comparables con ahora. */
export function relevant(observations, now, windowMinutes = 60, maxAgeDays = 60) {
  const tod = now - startOfDay(now);
  return observations.filter(o => {
    if (now - o.time > maxAgeDays * 864e5 || isWeekend(o.time) !== isWeekend(now)) return false;
    const d = Math.abs(o.time - startOfDay(o.time) - tod);
    return Math.min(d, 864e5 - d) <= windowMinutes * 6e4;
  }).map(o => ({ time: o.time, green: o.color === 'green' }));
}

const seconds = (ms, clock) => Math.floor((clock === 'day' ? ms - startOfDay(ms) : ms) / 1000);

/**
 * Prueba todas las combinaciones (duración, inicio y verde) y pondera cada una por lo bien que explica lo
 * visto. La previsión es la media ponderada: si varias hipótesis incompatibles encajan, la probabilidad
 * queda en tierra de nadie y la app calla. También compite "no tiene ciclo fijo".
 * El resultado es un objeto simple, para poder calcularlo en un worker.
 */
export function fitCycle(samples) {
  const times = samples.map(s => s.time).sort((a, b) => a - b);
  const passes = times.length ? 1 + times.slice(1).filter((t, i) => t - times[i] > 3e5).length : 0;
  const none = { passes, regularity: 0, cycle: null, confidence: 0, parts: [] };
  if (passes < MIN_PASSES) return none;

  const ERROR = 0.04;   // lecturas erróneas esperables
  const TEMPER = 0.25;  // los segundos de una misma pasada no son independientes
  const MIN_GREEN = 6;
  const n = samples.length, greens = samples.filter(s => s.green).length, rate = (greens + 1) / (n + 2);
  const hit = TEMPER * Math.log(1 - ERROR), miss = TEMPER * Math.log(ERROR), perHit = hit - miss;
  const nullLog = TEMPER * (greens * Math.log(rate) + (n - greens) * Math.log(1 - rate));

  const raw = [];
  for (const clock of ['day', 'epoch']) { // el regulador se resincroniza cada día, o nunca
    const t = samples.map(s => seconds(s.time, clock));
    for (let c = 30; c <= 150; c++) {
      const net = new Int32Array(c), prefix = new Int32Array(2 * c + 1);
      for (let i = 0; i < n; i++) net[t[i] % c] += samples[i].green ? 1 : -1;
      for (let i = 0; i < 2 * c; i++) prefix[i + 1] = prefix[i] + net[i % c];
      const maxGreen = Math.floor(c * 0.8);
      let top = -Infinity;
      for (let a = 0; a < c; a++) for (let g = MIN_GREEN; g <= maxGreen; g++) top = Math.max(top, prefix[a + g] - prefix[a]);
      const diff = new Float64Array(2 * c + 1);
      let total = 0;
      for (let a = 0; a < c; a++) for (let g = MIN_GREEN; g <= maxGreen; g++) {
        const e = (prefix[a + g] - prefix[a] - top) * perHit;
        if (e < -14) continue;
        const w = Math.exp(e);
        total += w; diff[a] += w; diff[a + g] -= w;
      }
      const green = new Array(c).fill(0);
      for (let i = 0, run = 0; i < 2 * c; i++) { run += diff[i]; green[i % c] += run / total; }
      const hits = n - greens + top;
      raw.push({ clock, cycle: c, green, log: hits * hit + (n - hits) * miss + Math.log(total / (c * (maxGreen - MIN_GREEN + 1))) });
    }
  }
  const top = Math.max(nullLog, ...raw.map(r => r.log));
  for (const r of raw) r.weight = Math.exp(r.log - top) / raw.length;
  const sum = raw.reduce((a, r) => a + r.weight, 0);
  if (!(sum > 0)) return none;
  const parts = raw.map(({ clock, cycle, green, weight }) => ({ clock, cycle, green, weight: weight / sum })).filter(p => p.weight > 1e-4);
  const cycle = parts.reduce((a, b) => (b.weight > a.weight ? b : a)).cycle;
  return {
    passes, regularity: sum / (sum + Math.exp(nullLog - top)), cycle, parts,
    confidence: parts.filter(p => Math.abs(p.cycle - cycle) <= 1).reduce((a, p) => a + p.weight, 0),
  };
}

/** Probabilidad de verde. Sin ciclo demostrado tiende a 0,5: "no lo sé". */
export function greenProbability(model, ms) {
  let p = 0;
  const day = seconds(ms, 'day'), epoch = seconds(ms, 'epoch');
  for (const c of model.parts) p += c.weight * c.green[(c.clock === 'day' ? day : epoch) % c.cycle];
  return model.regularity * p + (1 - model.regularity) * 0.5;
}

// ---------- Velocidad ----------
const COMFORT = 0.8;  // m/s²
const REQUIRED = 0.8; // probabilidad de verde

/** Segundos hasta el semáforo pasando suavemente de v0 a v (m/s). */
export function travelTime(dist, v0, v) {
  const ramp = Math.abs(v - v0) / COMFORT, rampDist = (v0 + v) / 2 * ramp;
  if (rampDist >= dist) {
    const a = v >= v0 ? COMFORT : -COMFORT;
    return (-v0 + Math.sqrt(Math.max(0, v0 * v0 + 2 * a * dist))) / a;
  }
  return ramp + (dist - rampDist) / v;
}

/** {type: 'learning' | 'hold' | 'adjust' | 'coast', kmh?} — nunca por encima del límite. */
export function advise({ distance: dist, speed, now, model, limit }) {
  const learning = { type: 'learning' };
  if (dist <= 40 || speed <= 3 || !model) return learning;
  const floor = Math.max(20, Math.ceil(limit * 0.6)); // tan despacio que no entorpezca
  const chance = kmh => {
    const t = travelTime(dist, speed, kmh / 3.6), margin = 1 + 0.06 * t; // absorbe errores de GPS
    let p = 1;
    for (let d = -margin; d <= margin; d++) p = Math.min(p, greenProbability(model, now + (t + d) * 1000));
    return p;
  };
  const current = speed * 3.6;
  if (current >= floor && current <= limit && chance(current) >= REQUIRED) return { type: 'hold', kmh: Math.floor(current) };
  let best = null;
  for (let k = floor; k <= limit; k++) {
    if (chance(k) >= REQUIRED && (best === null || Math.abs(k - current) < Math.abs(best - current))) best = k;
  }
  if (best !== null) return { type: 'adjust', kmh: best };
  // "Rojo previsto" exige que ningún instante de llegada posible sea verde.
  const early = travelTime(dist, speed, limit / 3.6), late = Math.max(early, travelTime(dist, speed, floor / 3.6));
  let any = 0;
  for (let t = early; t <= late; t++) any = Math.max(any, greenProbability(model, now + t * 1000));
  return any < 0.2 ? { type: 'coast' } : learning;
}
