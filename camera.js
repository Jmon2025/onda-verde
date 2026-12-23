// Cámara trasera y detector. Las imágenes se analizan en memoria: ni se guardan ni se envían.
const RAD = Math.PI / 180;

export class Detector {
  engine = null; ms = 0; #worker = null; #waiting = null;

  /** Intenta WebGPU y, si falla o da resultados erróneos, usa el procesador con el modelo pequeño. */
  async prepare(force) {
    if (this.engine && !force) return;
    const engines = force ? [force] : navigator.gpu ? ['webgpu', 'wasm'] : ['wasm'];
    let failure;
    for (const e of engines) {
      try { await this.#start(e); return; } catch (x) { failure = x; this.#worker?.terminate(); this.#worker = null; console.warn(e, x); }
    }
    throw new Error(`No se pudo cargar el detector (${failure.message}).`);
  }

  #start(engine) {
    this.#worker?.terminate();
    const w = this.#worker = new Worker(new URL('./vision-worker.js', import.meta.url), { type: 'module' });
    return new Promise((ok, no) => {
      const timer = setTimeout(() => no(new Error('tiempo agotado')), 90000);
      w.onerror = e => { clearTimeout(timer); no(new Error(e.message || 'error del worker')); };
      w.onmessage = ({ data }) => {
        clearTimeout(timer);
        if (data.type !== 'ready') return no(new Error(data.message));
        this.engine = data.engine; this.ms = data.ms;
        const settle = r => { this.#waiting?.(r); this.#waiting = null; };
        w.onmessage = ({ data }) => settle(data.type === 'result' ? data : null);
        w.onerror = () => settle(null);
        ok();
      };
      w.postMessage({ type: 'init', engine });
    });
  }

  /** null si el fotograma falló. */
  analyze(bitmap) {
    return new Promise(ok => { this.#waiting = ok; this.#worker.postMessage({ type: 'frame', bitmap }, [bitmap]); });
  }
}

export class Camera {
  #running = false; failures = 0;
  constructor(video, detector) { this.video = video; this.detector = detector; }

  async start(deviceId) {
    this.stop();
    const size = { width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 30 } };
    const open = v => navigator.mediaDevices.getUserMedia({ audio: false, video: { ...size, ...v } });
    try { this.stream = await open(deviceId ? { deviceId: { exact: deviceId } } : { facingMode: { ideal: 'environment' } }); }
    catch (e) {
      if (!deviceId || e.name === 'NotAllowedError') throw e;
      this.stream = await open({ facingMode: { ideal: 'environment' } });
    }
    this.video.srcObject = this.stream;
    await this.video.play();
  }

  stop() {
    this.#running = false;
    this.stream?.getTracks().forEach(t => t.stop());
    this.stream = this.video.srcObject = null;
  }

  get live() { return this.stream?.getVideoTracks()[0]?.readyState === 'live'; }

  /** Analiza unas 6 veces por segundo, sin acumular retraso si el dispositivo se calienta. */
  async run(fov, onResult) {
    this.#running = true;
    const stream = this.stream;
    while (this.#running && stream === this.stream) {
      const t = performance.now();
      if (this.video.readyState >= 2 && !document.hidden) {
        try {
          const r = await this.detector.analyze(await createImageBitmap(this.video));
          this.failures = r ? 0 : this.failures + 1;
          if (r && this.#running) onResult(r, principal(r, fov()));
        } catch { this.failures++; }
      }
      await new Promise(ok => setTimeout(ok, Math.max(20, 160 - (performance.now() - t))));
    }
  }
}

/** El mayor de los que muestran color: el más cercano orientado hacia nosotros. */
export function principal(r, fov) {
  const long = Math.max(r.width, r.height), focal = long / 2 / Math.tan(fov * RAD / 2);
  const b = r.lights.filter(l => l.color).sort((a, b) => b.h - a.h)[0];
  return b ? { color: b.color, height: b.h / long, offset: Math.atan((b.x + b.w / 2 - r.width / 2) / focal) / RAD } : null;
}
