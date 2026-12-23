// Datos en IndexedDB, solo en este dispositivo. MemoryStore se usa en la demostración y en las pruebas.
import { matchLight } from './core.js';

const done = r => new Promise((ok, no) => { r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error); });
const complete = tx => new Promise((ok, no) => { tx.oncomplete = () => ok(); tx.onerror = tx.onabort = () => no(tx.error); });

export class IdbStore {
  static async open(name = 'onda-verde') {
    const r = indexedDB.open(name, 1);
    r.onupgradeneeded = () => {
      r.result.createObjectStore('lights', { keyPath: 'id' });
      const o = r.result.createObjectStore('observations', { keyPath: 'id' });
      o.createIndex('light', 'light');
      o.createIndex('pass', 'pass');
    };
    const s = new IdbStore();
    s.db = await done(r);
    return s;
  }
  #get(store) { return this.db.transaction(store).objectStore(store); }
  async #write(stores, work) { const tx = this.db.transaction(stores, 'readwrite'); work(...stores.map(s => tx.objectStore(s))); await complete(tx); }

  lights() { return done(this.#get('lights').getAll()); }
  count() { return done(this.#get('observations').count()); }
  observations(light) { return done(light ? this.#get('observations').index('light').getAll(light) : this.#get('observations').getAll()); }
  addObservation(o) { return this.#write(['observations'], s => s.put(o)); }
  putAll(lights, observations) {
    return this.#write(['lights', 'observations'], (l, o) => { lights.forEach(x => l.put(x)); observations.forEach(x => o.put(x)); });
  }
  async deleteLight(id) {
    const keys = await done(this.#get('observations').index('light').getAllKeys(id));
    await this.#write(['lights', 'observations'], (l, o) => { l.delete(id); keys.forEach(k => o.delete(k)); });
  }
  clear() { return this.#write(['lights', 'observations'], (l, o) => { l.clear(); o.clear(); }); }
}

export class MemoryStore {
  #l = new Map(); #o = new Map();
  async lights() { return [...this.#l.values()]; }
  async count() { return this.#o.size; }
  async observations(light) { return [...this.#o.values()].filter(o => !light || o.light === light); }
  async addObservation(o) { this.#o.set(o.id, { ...o }); }
  async putAll(l, o) { l.forEach(x => this.#l.set(x.id, { ...x })); o.forEach(x => this.#o.set(x.id, { ...x })); }
  async deleteLight(id) { this.#l.delete(id); for (const [k, o] of this.#o) if (o.light === id) this.#o.delete(k); }
  async clear() { this.#l.clear(); this.#o.clear(); }
}

export async function exportData(store) {
  return { app: 'onda-verde', version: 1, lights: await store.lights(), observations: await store.observations() };
}

/** Une una copia (por ejemplo la del iPad con la del iPhone) sin duplicar nada. */
export async function importData(store, data) {
  const num = (o, ...k) => k.every(x => Number.isFinite(o?.[x]));
  if (data?.app !== 'onda-verde' || data.version !== 1 || !Array.isArray(data.lights) || !Array.isArray(data.observations)
    || !data.lights.every(l => typeof l.id === 'string' && num(l, 'lat', 'lon', 'heading', 'passes'))
    || !data.observations.every(o => typeof o.id === 'string' && typeof o.pass === 'string' && ['red', 'amber', 'green'].includes(o.color)
      && num(o, 'time', 'lat', 'lon', 'heading', 'speed', 'distance', 'height'))) {
    throw new Error('El archivo no es una copia de Onda Verde.');
  }
  const lights = await store.lights(), map = new Map(), touched = new Map();
  for (const l of data.lights) {
    let target = lights.find(x => x.id === l.id) ?? matchLight(l, lights);
    if (!target) { target = { ...l }; lights.push(target); }
    map.set(l.id, target.id);
    touched.set(target.id, target);
  }
  const observations = data.observations.map(o => ({ ...o, light: map.get(o.light) ?? null }));
  await store.putAll([], observations);
  for (const l of touched.values()) l.passes = new Set((await store.observations(l.id)).map(o => o.pass)).size || l.passes;
  await store.putAll([...touched.values()], []);
}
