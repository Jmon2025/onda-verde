import test from 'node:test';
import assert from 'node:assert/strict';
import * as C from '../core.js';

const home = { lat: 40.4168, lon: -3.7038 };
function rng(s) { return () => { s = (s + 0x6D2B79F5) | 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32; }; }

function image(lit, rgb, body = [30, 32, 30]) {
  const w = 20, h = 60, px = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    px.set([...((x - 10) ** 2 + (y - 10 - 20 * lit) ** 2 < 49 ? rgb : body), 255], (y * w + x) * 4);
  }
  return [px, w, h];
}

test('colores, también con carcasa amarilla', () => {
  assert.equal(C.classifyColor(...image(0, [250, 40, 30])), 'red');
  assert.equal(C.classifyColor(...image(1, [255, 170, 30])), 'amber');
  assert.equal(C.classifyColor(...image(2, [40, 250, 180])), 'green');
  assert.equal(C.classifyColor(...image(1, [30, 30, 30])), null);
  const yellow = [200, 140, 30];
  assert.equal(C.classifyColor(...image(1, [30, 30, 30], yellow)), null);
  assert.equal(C.classifyColor(...image(0, [250, 40, 30], yellow)), 'red');
  assert.equal(C.classifyColor(...image(2, [40, 250, 180], yellow)), 'green');
});

test('dos semáforos seguidos: dos pasadas bien situadas, y calibración por GPS', () => {
  const r = rng(3), at = [200, 330], K = 0.65, trueK = 0.8, t = new C.PassTracker(), passes = [];
  for (let s = 0; s < 40; s++) {
    const x = s * 12, a = at.find(p => p - x > 12 && p - x < 110);
    if (a) for (let i = 0; i < 6; i++) { const h = trueK / (a - x) * (0.95 + 0.1 * r()); t.add({ color: 'red', height: h, distance: K / h, offset: 0 }); }
    const g = C.move(C.move(home, x, 45), 3 * r(), 360 * r());
    const { finished } = t.tick({ time: s * 1000, ...g, heading: 45, speed: 12 });
    if (finished) passes.push(finished);
  }
  const l = t.finish(); if (l) passes.push(l);
  assert.equal(passes.length, 2);
  passes.forEach((p, i) => {
    const k = C.calibrate(p.observations);
    assert.ok(Math.abs(k - trueK) < 0.12, `K=${k}`);
    const place = C.locate(p.observations.map(o => ({ ...o, distance: k / o.height })));
    assert.ok(C.distance(place, C.move(home, at[i], 45)) < 12);
  });
});

test('siguiente semáforo: ignora sentido contrario, los de detrás y calles paralelas', () => {
  const L = (id, m, b, heading) => ({ id, ...C.move(home, m, b), heading });
  const n = C.nextLight({ ...home, heading: 90 }, [L('contrario', 100, 90, 270), L('detrás', 50, 270, 90), L('paralela', 120, 150, 90), L('bueno', 200, 90, 90)]);
  assert.equal(n.light.id, 'bueno');
});

// ----- Simulación de semanas de viajes -----
const day0 = new Date(2026, 8, 7, 8).getTime();
function arrival(day, r) { const d = new Date(day0); d.setDate(d.getDate() + day); return [0, 6].includes(d.getDay()) ? null : d.getTime() + (r() - 0.5) * 18e5; }
function green(l, ms) {
  if (l.adaptive) {
    let t = new Date(ms).setHours(7, 0, 0, 0), g = false; const r = rng(t / 1000 | 0);
    for (;;) { t += (15 + 60 * r()) * 1000; if (t > ms) return g; g = !g; }
  }
  const s = (l.epoch ? ms : ms - new Date(ms).setHours(0, 0, 0, 0)) / 1000 - l.offset;
  return ((s % l.cycle) + l.cycle) % l.cycle < l.green;
}
function train(l, days, r) {
  const out = [];
  for (let d = 0; d < days; d++) {
    const a = arrival(d, r); if (!a) continue;
    for (let t = a - 7000, n = 0; n < 120; n++, t += 1000) { const g = green(l, t); out.push({ time: t, green: r() < 0.05 ? !g : g }); if (t >= a && g) break; }
  }
  return out;
}
function evaluate(l, m, r) {
  const e = { advised: 0, ok: 0, coast: 0, base: 0, total: 0 }, speed = 45 / 3.6, distance = 300;
  for (let d = 60; d < 130; d++) {
    const now = arrival(d, r); if (!now) continue;
    e.total++; if (green(l, now + distance / speed * 1000)) e.base++;
    const a = C.advise({ distance, speed, now, model: m, limit: 50 });
    if (a.kmh) { assert.ok(a.kmh <= 50 && a.kmh >= 30); e.advised++; if (green(l, now + C.travelTime(distance, speed, a.kmh / 3.6) * 1000)) e.ok++; }
    if (a.type === 'coast') e.coast++;
  }
  return e;
}

test('semáforos con ciclo fijo: acierta tras seis semanas y calla la primera', () => {
  let ok = 0, advised = 0, base = 0, total = 0;
  [[90, 40, 13], [75, 30, 50], [120, 45, 77], [100, 55, 3, true], [60, 25, 31]].forEach(([cycle, g, offset, epoch], i) => {
    const l = { cycle, green: g, offset, epoch };
    assert.equal(evaluate(l, C.fitCycle(train(l, 7, rng(i + 50))), rng(1)).advised, 0);
    const m = C.fitCycle(train(l, 42, rng(i + 100))), e = evaluate(l, m, rng(i));
    assert.ok(Math.abs(m.cycle - cycle) <= 1);
    ok += e.ok; advised += e.advised; base += e.base; total += e.total;
  });
  console.log(`consejos que llegan en verde: ${ok}/${advised}; sin app: ${base}/${total}`);
  assert.ok(ok / advised > 0.9 && advised > total * 0.4);
});

test('semáforos adaptativos: no opina', () => {
  let spoke = 0, total = 0;
  for (let i = 0; i < 5; i++) { const l = { adaptive: true }, e = evaluate(l, C.fitCycle(train(l, 42, rng(i + 9))), rng(i)); spoke += e.advised + e.coast; total += e.total; }
  assert.ok(spoke / total < 0.1);
});
