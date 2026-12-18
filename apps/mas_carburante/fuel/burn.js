'use strict';
/**
 * burn.js - the fuel the engine burns, in litres, from the engine unit (0.14.0).
 *
 * The idea and the identifiers are those of Redline's and Fuel Log's fuel.js (cauliflowermossgrape/idrive7-apps and
 * enjoyposterstore-gif/flap-cleaner, MIT): the engine unit (DME, 0x12) asked once a second while the engine runs,
 * the first of these that answers (kit/dids.js remembers which):
 *   UDS 22 5656  VOLUM_STROM_KRAFTST_MLS_LOKAL, u16 x 0.00119209 ml/s
 *   OBD 01 5E    engine fuel rate, u16 x 0.05 l/h
 *   UDS 22 4521  fuel mass flow, u16 x 0.1 kg/h, over petrol's 0.745 kg/l
 * Only READING, through the kit's ReadOnlyDiag: it refuses every service but 22 / 01 / 09 before the transport, so
 * nothing can be written, cleared or reset in any unit. No session change, no tester present.
 * When the engine unit's figure is stale (the link busy, a miss), the car's fuel injection signal
 * (CDS2.statusInjectionVolume, a counter) times a factor learned against the engine unit stands in (Flow, as Live
 * Data's). The engine off (start-stop): 0.
 *
 *   const b = new Burn({ signals, log, k });     // k: the learned factor, kept by the caller (b.onK)
 *   b.injection(raw, t);   b.engine(state);      // the car's signals
 *   setInterval(() => b.tick(), 1000);           // asks the unit (engine running) and returns the litres since the last tick
 *   b.lph, b.src                                 // now: l/h and where from ('motore', 'iniezione', 'spento', '')
 *
 * Node 8.
 */
const { ReadOnlyDiag } = require('./kit/readonly-diag');
const { DidReader } = require('./kit/dids');

const FRESH_MS = 3000, HOLD_MS = 20000, MISSES = 5, BACKOFF_MS = 30000, MAX_LPH = 60;
const CANDIDATES = [
    { ecu: 0x12, did: '5656', bytes: 2, at: 0, factor: 0.00119209 * 3.6, offset: 0, min: 0, max: 150, timeoutMs: 1500 },
    { ecu: 0x12, obd: '5E', bytes: 2, at: 0, factor: 0.05, offset: 0, min: 0, max: 150, timeoutMs: 1500 },
    { ecu: 0x12, did: '4521', bytes: 2, at: 0, factor: 0.1 / 0.745, offset: 0, min: 0, max: 150, timeoutMs: 1500 },
];
const ENGINE = { MOTOR_AUS: 'off', MOTOR_STARTET: 'starting', MOTOR_LAEUFT: 'running', 0: 'off', 1: 'starting', 2: 'running' };

/** The injection signal as a counter (16 bit, it wraps): counts a second, times k learned from the engine unit. */
class Flow {
    constructor(k) { this.k = k || null; this.last = null; this.acc = 0; this.accT = 0; this.rate = null; this.rateT = 0; this.ratios = []; }
    feed(raw, t) {
        if (typeof raw === 'string' && /^\d+$/.test(raw)) raw = Number(raw);
        if (typeof raw !== 'number' || !isFinite(raw)) return;
        if (this.last && t > this.last.t) {
            const d = (raw - this.last.raw + 65536) % 65536, dt = t - this.last.t;
            if (dt > 5000 || d > 40000) { this.acc = 0; this.accT = 0; }
            else {
                this.acc += d; this.accT += dt;
                if (this.accT >= 1000) { this.rate = this.acc / this.accT * 1000; this.rateT = t; this.acc = 0; this.accT = 0; }
            }
        }
        this.last = { raw: raw, t: t };
    }
    rateAt(now) { if (!this.last) return null; return now - this.last.t > 3000 ? 0 : this.rate; }
    lph(now) { const r = this.rateAt(now); return r === null || !this.k ? null : r * this.k; }
    /** One pair (engine unit l/h, counter rate): k is the middle of the last 30 once 10 of them agree. True: k changed. */
    learn(lph, now) {
        const r = this.rateAt(now);
        if (!(r > 0) || !(lph > 0.5) || now - this.rateT > 1500) return false;
        this.ratios.push(lph / r);
        if (this.ratios.length > 30) this.ratios.shift();
        if (this.ratios.length < 10) return false;
        const s = this.ratios.slice().sort((a, b) => a - b);
        if (s[Math.floor(s.length * 3 / 4)] / s[Math.floor(s.length / 4)] > 1.3) return false;
        const k = s[Math.floor(s.length / 2)], old = this.k;
        this.k = k;
        return !old || Math.abs(k - old) / old > 0.02;
    }
}

class Burn {
    constructor(o) {
        this.signals = o.signals; this.log = o.log; this.now = o.now || Date.now;
        this.flow = new Flow(o.k);
        this.onK = null;
        this.state = null;             // the engine: 'off' | 'starting' | 'running' | null (not known)
        this.dme = null;               // { lph, t }
        this.link = null; this.rd = null; this.busy = false; this.misses = 0; this.nextAt = 0; this.src0 = '';
        this.lph = null; this.src = '';
        this.lastTick = 0;
        this.total = 0;                // litres since the app started (the log)
    }
    get k() { return this.flow.k; }
    injection(raw, t) { this.flow.feed(raw, t || this.now()); }
    engine(v) { const e = v && ENGINE[v.statusEngineRunDrive]; if (e) this.state = e; }

    async _poll() {
        const now = this.now();
        if (this.busy || now < this.nextAt) return;
        this.busy = true;
        try {
            if (!this.link) this.link = await new ReadOnlyDiag(this.signals, this.log).init();
            if (!this.rd) this.rd = new DidReader(this.link, { ecu: 0x12 });
            const v = await this.rd.value('fuel', CANDIDATES);
            if (v === null) {
                if (++this.misses >= MISSES) {
                    this.misses = 0; this.nextAt = this.now() + BACKOFF_MS; this.link.wake(0x12);
                    this.log.info('fuel: no figure from the engine unit 5 times (' + Object.keys(this.rd.raws).map((x) => x + ' ' + this.rd.raws[x].why).join(', ') + '): again in 30 s');
                }
                return;
            }
            this.misses = 0;
            const t = this.now(), src = DidReader.label(CANDIDATES[this.rd.pick.fuel || 0]);
            if (src !== this.src0) { this.src0 = src; this.log.info('fuel: the engine unit\'s figure from ' + src + ': ' + v.toFixed(2) + ' l/h'); }
            this.dme = { lph: v, t: t };
            if (this.flow.learn(v, t)) { this.log.info('fuel: injection signal learned, k ' + this.flow.k.toPrecision(4)); if (this.onK) this.onK(this.flow.k); }
        } catch (e) {
            this.log.warn('fuel: ' + (e && e.message || e));
            this.nextAt = this.now() + BACKOFF_MS;
        } finally { this.busy = false; }
    }

    /** Once a second: asks the engine unit (engine running) and returns the litres burned since the last tick. */
    tick() {
        const now = this.now();
        if (this.state === 'running') this._poll();
        let lph = null, src = '';
        if (this.state === 'off') { lph = 0; src = 'spento'; }
        else if (this.dme && now - this.dme.t <= FRESH_MS) { lph = this.dme.lph; src = 'motore'; }
        else if (this.flow.lph(now) !== null) { lph = this.flow.lph(now); src = 'iniezione'; }
        else if (this.dme && now - this.dme.t <= HOLD_MS) { lph = this.dme.lph; src = 'motore'; }
        this.lph = lph; this.src = src;
        const dt = this.lastTick ? Math.min(5000, now - this.lastTick) : 0;
        this.lastTick = now;
        if (lph === null || !(dt > 0)) return null;
        const l = Math.min(lph, MAX_LPH) * dt / 3600000;
        this.total += l;
        return l;
    }
}

module.exports = { Burn, Flow, CANDIDATES };
