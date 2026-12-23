// Recorrido inventado para ver la app sin conducir, y para probarla de principio a fin.
import { move } from './core.js';
import { MemoryStore } from './store.js';

export const START = { lat: 40.4405, lon: -3.6905 };
const HEADING = 5;
export const LIGHTS = [{ at: 420, cycle: 90, green: 40, offset: 13 }, { at: 820, cycle: 75, green: 32, offset: 50 }, { at: 1250, cycle: 100, green: 45, offset: 71 }];
export const END = 1400;

export const isGreen = (l, ms) => {
  const s = Math.floor((ms - new Date(ms).setHours(0, 0, 0, 0)) / 1000);
  return (((s - l.offset) % l.cycle) + l.cycle) % l.cycle < l.green;
};

export class DemoCar {
  x = 0; v = 12.5; stops = 0;
  constructor(follow = true) { this.follow = follow; }
  get place() { return move(START, this.x, HEADING); }

  /** Avanza un segundo y alimenta la sesión como harían el GPS y la cámara. */
  async step(session, now) {
    const l = LIGHTS.find(l => l.at > this.x);
    if (l) {
      const d = l.at - this.x, green = isGreen(l, now), a = session.advice;
      if (!green && d < 28) { if (this.v > 0) this.stops++; this.v = 0; }
      else {
        const target = this.follow && a.kmh ? a.kmh / 3.6 : this.follow && a.type === 'coast' ? 9 : 12.5;
        this.v += Math.max(-1.5, Math.min(1.5, target - this.v));
        if (this.v < 3) this.v = 3;
      }
      if (d < 110 && d > 12) for (let i = 0; i < 5; i++) {
        session.sighting({ color: green ? 'green' : 'red', height: session.scale.get() / d * (0.95 + 0.1 * Math.random()), offset: 0 });
      }
    }
    session.position({ ...this.place, speed: this.v, heading: this.v > 1 ? HEADING : null, accuracy: 5 }, now);
    await session.tick(now);
    this.x += this.v;
    return this.x < END;
  }
}

/** Datos de cuatro semanas de viajes anteriores a esta misma hora. */
export async function demoStore(now = Date.now()) {
  const store = new MemoryStore(), lights = [], observations = [];
  LIGHTS.forEach((l, i) => lights.push({ id: `demo-${i}`, ...move(START, l.at, HEADING), heading: HEADING, passes: 0, limit: null }));
  const weekend = [0, 6].includes(new Date(now).getDay());
  for (let day = 28; day > 0; day--) {
    const d = new Date(now); d.setDate(d.getDate() - day);
    if ([0, 6].includes(d.getDay()) !== weekend && !weekend) continue;
    if (weekend && ![0, 6].includes(d.getDay())) continue;
    LIGHTS.forEach((l, i) => {
      // Dos viajes por día para que también haya datos suficientes en fin de semana.
      for (const shift of [-600 + 53 * day % 500, 200 + 97 * day % 500]) {
        const t0 = d.getTime() + shift * 1000, pass = `demo-${day}-${i}-${shift}`;
        for (let s = 0; s < 70; s++) {
          const t = t0 + s * 1000, dist = Math.max(20, 90 - s * 12), green = isGreen(l, t);
          const p = move(START, l.at - dist, HEADING);
          observations.push({ id: `${pass}-${t}`, pass, light: `demo-${i}`, time: t, ...p, heading: HEADING, speed: dist > 20 ? 12 : 0, color: green ? 'green' : 'red', distance: dist, height: 0.65 / dist, offset: 0 });
          if (green && dist <= 20) break;
        }
        lights[i].passes++;
      }
    });
  }
  await store.putAll(lights, observations);
  return store;
}
