// Une cámara, GPS, datos y motor. Todo lo externo se inyecta: la demostración y las pruebas usan esta misma clase.
import { PassTracker, advise, calibrate, distance, bearing, locate, matchLight, nextLight, refine, relevant } from './core.js';

export class DriveSession {
  advice = { type: 'learning' }; next = null; seen = null; speed = 0; gps = false; recorded = 0; lights = [];
  #tracker = new PassTracker(); #fix = null; #heading = null; #anchor = null;
  #model = null; #fitting = false; #lastFit = 0; #history = null; #spoken = null; #busy = false;

  /** fit(samples) → modelo; speak(texto); settings: {limit, voice}; scale: {get(), add(k)} */
  constructor({ store, fit, speak, settings, scale }) { Object.assign(this, { store, fit, speak, settings, scale }); }

  get lastPosition() { return this.#fix; }

  async load() { this.lights = await this.store.lights(); this.recorded = await this.store.count(); }

  /** Detección de la cámara: {color, height (fracción del lado largo), offset (grados)} */
  sighting(s) { this.#tracker.add({ ...s, distance: this.scale.get() / s.height }); }

  /** Posición GPS: {lat, lon, speed, heading, accuracy}; velocidad y rumbo pueden faltar. */
  position(p, now) {
    if (!(p.accuracy < 30)) return;
    let speed = p.speed;
    if (!Number.isFinite(speed) || speed < 0) {
      const dt = this.#fix ? (now - this.#fix.time) / 1000 : 0;
      speed = dt > 0.5 ? distance(this.#fix, p) / dt : 0;
    }
    // Parado, el rumbo del GPS gira al azar: se conserva el último bueno.
    if (Number.isFinite(p.heading) && p.heading >= 0) { if (speed > 1.5) this.#heading = p.heading; }
    else if (this.#anchor && distance(this.#anchor, p) > 10) this.#heading = bearing(this.#anchor, p);
    if (!this.#anchor || distance(this.#anchor, p) > 10) this.#anchor = { lat: p.lat, lon: p.lon };
    this.#fix = { lat: p.lat, lon: p.lon, speed, time: now };
  }

  /** Una vez por segundo. */
  async tick(now) {
    if (this.#busy) return;
    this.#busy = true;
    try { await this.#step(now); } finally { this.#busy = false; }
  }

  async #step(now) {
    const f = this.#fix, age = f ? now - f.time : Infinity;
    // Safari puede dejar de enviar posiciones mientras el coche está parado.
    this.gps = this.#heading !== null && (age < 4000 || (f?.speed < 1.5 && age < 180000));
    if (!this.gps) { this.advice = { type: 'learning' }; this.next = null; this.seen = null; return; }
    this.speed = f.speed;
    const car = { time: now, lat: f.lat, lon: f.lon, heading: this.#heading, speed: f.speed };

    const { observation, finished } = this.#tracker.tick(car);
    this.seen = observation?.color ?? null;
    if (observation) { await this.store.addObservation(observation); this.recorded++; }
    if (finished) await this.#absorb(finished);

    this.next = nextLight(car, this.lights);
    this.advice = { type: 'learning' };
    if (!this.next) return;
    const { light, distance: dist } = this.next;
    await this.#refit(light, dist, now);
    if (this.#model?.light !== light.id) return;
    this.advice = advise({ distance: dist, speed: f.speed, now, model: this.#model.value, limit: light.limit ?? this.settings.limit });
    this.#say(light.id, now);
  }

  /** Cierra una pasada: calibra, sitúa el semáforo y le asigna las observaciones. */
  async #absorb(pass) {
    const k = calibrate(pass.observations);
    if (k) this.scale.add(k);
    const place = locate(pass.observations);
    if (!place) return;
    const known = matchLight(place, this.lights);
    const light = known ? refine(known, place) : { id: crypto.randomUUID(), passes: 1, limit: null, ...place };
    await this.store.putAll([light], pass.observations.map(o => ({ ...o, light: light.id })));
    this.lights = [...this.lights.filter(l => l.id !== light.id), light];
    if (this.#history?.light === light.id) this.#history = null;
  }

  /** Recalcula el ciclo al cambiar de semáforo y, mientras se ve, cada 5 s con lo que muestra la cámara. */
  async #refit(light, dist, now) {
    const changed = this.#model?.light !== light.id;
    if (this.#fitting || now - this.#lastFit < (changed ? 1000 : 5000)) return;
    if (this.#history?.light !== light.id) this.#history = { light: light.id, observations: await this.store.observations(light.id) };
    let data = this.#history.observations;
    const live = this.#tracker.current?.observations, last = live?.at(-1);
    if (last && now - last.time < 3000 && Math.abs(last.distance - dist) < Math.max(25, dist * 0.35)) data = data.concat(live);
    else if (!changed) return;
    this.#fitting = true;
    this.#lastFit = now;
    this.pending = this.fit(relevant(data, now))
      .then(value => { this.#model = { light: light.id, value }; })
      .finally(() => { this.#fitting = false; });
  }

  #say(light, now) {
    const a = this.advice;
    if (!this.settings.voice || (a.type !== 'adjust' && a.type !== 'coast')) return;
    const l = this.#spoken;
    if (l?.light === light) {
      if (now - l.time < 8000) return;
      if (l.advice.type === a.type && (a.type === 'coast' || Math.abs(l.advice.kmh - a.kmh) < 5)) return;
    }
    this.#spoken = { advice: a, light, time: now };
    this.speak(a.type === 'coast' ? 'Rojo previsto. Levanta el pie.' : `A ${a.kmh} por hora llegas en verde.`);
  }

  async stop() {
    const p = this.#tracker.finish();
    if (p) await this.#absorb(p);
  }
}
