import test from 'node:test';
import assert from 'node:assert/strict';
import { DriveSession } from '../session.js';
import { MemoryStore, exportData, importData } from '../store.js';
import { DemoCar, demoStore, LIGHTS, START } from '../demo.js';
import { distance, fitCycle, move } from '../core.js';

const said = [];
const make = store => new DriveSession({ store, fit: async s => fitCycle(s), speak: t => said.push(t), settings: { limit: 50, voice: true }, scale: { get: () => 0.65, add() {} } });
async function trip(store, now, follow) {
  const s = make(store), car = new DemoCar(follow); await s.load();
  while (await car.step(s, now)) { await s.pending; now += 1000; assert.ok(!s.advice.kmh || s.advice.kmh <= 50); }
  await s.stop();
  return { s, stops: car.stops };
}

test('aprende de cero conduciendo y luego reduce paradas', async () => {
  const store = new MemoryStore(), t = d => new Date(2026, 8, 7 + d, 8, (d * 7) % 20, (d * 37) % 60).getTime();
  for (let d = 0; d < 28; d++) if (![0, 6].includes(new Date(t(d)).getDay())) await trip(store, t(d), false);
  const lights = await store.lights();
  assert.equal(lights.length, 3);
  for (const l of lights) { assert.equal(l.passes, 20); assert.ok(Math.min(...LIGHTS.map(x => distance(l, move(START, x.at, 5)))) < 10); }
  let withApp = 0, without = 0, n = 0;
  for (let i = 0; i < 40; i++) {
    const at = t(28) + i * 31000;
    withApp += (await trip(store, at, true)).stops; without += (await trip(store, at, false)).stops; n += 3;
  }
  console.log(`paradas en ${n} semáforos: ${withApp} con la app, ${without} sin ella; última voz: ${said.at(-1)}`);
  assert.ok(withApp < without);
});

test('copia: importar en otro dispositivo une sin duplicar', async () => {
  const a = await demoStore(), data = JSON.parse(JSON.stringify(await exportData(a))), b = new MemoryStore();
  await importData(b, data); await importData(b, data);
  assert.equal((await b.lights()).length, 3);
  assert.equal(await b.count(), await a.count());
  // Mismo semáforo aprendido por separado en el otro dispositivo
  const other = structuredClone(data); other.lights.forEach(l => { l.id += 'x'; Object.assign(l, move(l, 8, 90)); });
  other.observations.forEach(o => { o.id += 'x'; o.pass += 'x'; o.light += 'x'; });
  await importData(b, other);
  assert.equal((await b.lights()).length, 3);
  assert.equal(await b.count(), 2 * await a.count());
  assert.equal((await b.lights())[0].passes, 2 * data.lights[0].passes);
  await assert.rejects(importData(b, { app: 'otra' }));
});
