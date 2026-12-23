// Detector en segundo plano: recibe un fotograma, devuelve los semáforos con su color.
import { classifyColor } from './core.js';

const W = 640, H = 384, MIN_SCORE = 0.3;
const canvas = new OffscreenCanvas(W, H), ctx = canvas.getContext('2d', { willReadFrequently: true });
const crop = new OffscreenCanvas(64, 64), cropCtx = crop.getContext('2d', { willReadFrequently: true });
const input = new Float32Array(3 * W * H);
let ort, session, gpu;

onmessage = async ({ data }) => {
  try {
    if (data.type === 'init') await init(data.engine);
    else if (data.type === 'frame') postMessage({ type: 'result', ...(await analyze(data.bitmap)) });
  } catch (e) { postMessage({ type: 'error', message: String(e?.message ?? e) }); }
};

async function init(engine) {
  gpu = engine === 'webgpu';
  if (gpu && !navigator.gpu) throw new Error('Sin WebGPU');
  ort = await import(gpu ? './vendor/ort.webgpu.min.mjs' : './vendor/ort.wasm.min.mjs');
  ort.env.wasm.wasmPaths = new URL('./vendor/', import.meta.url).href;
  ort.env.wasm.numThreads = 1; // los hilos exigen cabeceras que un alojamiento estático no suele enviar
  const model = gpu ? 's' : 'n';
  session = await ort.InferenceSession.create(new URL(`./models/lights-${model}.onnx`, import.meta.url).href, { executionProviders: [engine] });
  await selfTest(model);
  const t = performance.now();
  for (let i = 0; i < 3; i++) await run();
  postMessage({ type: 'ready', engine, ms: Math.round((performance.now() - t) / 3) });
}

/** Algunas GPU devuelven números erróneos sin avisar: se compara con un resultado conocido. */
async function selfTest(model) {
  for (let c = 0; c < 3; c++) for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) input[(c * H + y) * W + x] = ((x * (c + 3) + y * (5 - c)) % 97) / 96;
  [[1, .15, .1], [1, .7, .1], [.1, 1, .7]].forEach((color, i) => {
    const x0 = 80 + 200 * i;
    for (let c = 0; c < 3; c++) {
      for (let y = 100; y < 220; y++) input.fill(0.08, (c * H + y) * W + x0, (c * H + y) * W + x0 + 44);
      for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if ((x - x0 - 22) ** 2 + (y - 120 - 40 * i) ** 2 < 196) input[(c * H + y) * W + x] = color[c];
    }
  });
  const expected = (await (await fetch(new URL('./models/selftest.json', import.meta.url))).json())[model], out = await run();
  const errors = expected.flatMap((row, i) => row.slice(0, 4).map((v, j) => Math.abs(v - out[i * 252 * 5 + j]))).sort((a, b) => a - b);
  if (!(errors[errors.length * 0.9 | 0] < 2)) throw new Error('La GPU no calcula bien');
}

async function run() {
  const out = await session.run({ images: new ort.Tensor('float32', input, [1, 3, H, W]) });
  const data = out.boxes.data;
  out.boxes.dispose?.();
  return data;
}

/** Zonas a analizar: la general y, con GPU, otra central a tamaño real para los semáforos lejanos. */
function regions(w, h) {
  const s = Math.max(w, h) / 1920, wide = w > h
    ? { w: 0.6 * w, h: 0.36 * w, x: 0.2 * w, y: Math.max(0, 0.62 * h - 0.36 * w) }
    : { w, h: 0.6 * w, x: 0, y: h / 2 - 0.48 * w };
  return gpu ? [wide, { w: 640 * s, h: 384 * s, x: w / 2 - 320 * s, y: h / 2 - 290 * s }] : [wide];
}

async function analyze(bitmap) {
  const t = performance.now(), { width: w, height: h } = bitmap, boxes = [];
  for (const r of regions(w, h)) {
    ctx.drawImage(bitmap, r.x, r.y, r.w, r.h, 0, 0, W, H);
    const px = ctx.getImageData(0, 0, W, H).data;
    for (let i = 0, n = W * H; i < n; i++) {
      input[i] = px[i * 4] / 255; input[i + n] = px[i * 4 + 1] / 255; input[i + 2 * n] = px[i * 4 + 2] / 255;
    }
    const out = await run(), k = r.w / W;
    for (let i = 0; i < out.length; i += 5) {
      if (out[i + 4] < MIN_SCORE) continue;
      const bw = out[i + 2], bh = out[i + 3], x = out[i] - bw / 2, y = out[i + 1] - bh / 2;
      // Una caja cortada por el borde de la zona daría una distancia falsa.
      if (x < 2 || y < 2 || x + bw > W - 2 || y + bh > H - 2) continue;
      boxes.push({ x: r.x + x * k, y: r.y + y * k, w: bw * k, h: bh * k, score: out[i + 4] });
    }
  }
  boxes.sort((a, b) => b.score - a.score);
  const kept = [];
  for (const b of boxes) if (!kept.some(k => overlap(k, b) > 0.45)) kept.push(b);
  const lights = kept.filter(b => b.h >= 10 && b.h > 1.2 * b.w).slice(0, 12).map(b => ({ ...b, color: colorOf(bitmap, b) }));
  bitmap.close();
  return { lights, width: w, height: h, ms: Math.round(performance.now() - t) };
}

function overlap(a, b) {
  const iw = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x), ih = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
  if (iw <= 0 || ih <= 0) return 0;
  return iw * ih / (a.w * a.h + b.w * b.h - iw * ih);
}

function colorOf(bitmap, b) {
  const s = Math.min(1, 96 / b.h), w = Math.round(b.w * s), h = Math.round(b.h * s);
  if (w < 3 || h < 6) return null;
  if (crop.width < w) crop.width = w;
  if (crop.height < h) crop.height = h;
  cropCtx.drawImage(bitmap, b.x, b.y, b.w, b.h, 0, 0, w, h);
  return classifyColor(cropCtx.getImageData(0, 0, w, h).data, w, h);
}
