'use strict';
/**
 * fuellog.js - the refuelling diary: refuels found from the car's own tank gauge and odometer, the real
 * consumption between them and what they cost.
 *
 * The car (de.bmw.infotainment.KombiIF.statusRangeTankStatus, as cauliflowermossgrape's Live Data reads it):
 * fluidLevelFuelTank (litres), mileageKilometre (km). A refuel is the tank rising by RISE_L or more within
 * NEAR_KM: the car is filled with the engine off, so the jump shows at the next start. The gauge settles slowly,
 * so a further rise within NEAR_KM of a refuel is added to it.
 *
 * Consumption needs no full tank: the fuel used between two refuels is the level after the first minus the
 * level before the second (both read by the car), over the km between them.
 *
 * State (one JSON object, main.js keeps it in <data>/diario.json):
 *   { last: { km, level, at }, refuels: [{ at, km, litres, before, after, price, where }] }
 * price (EUR/l) and where (the station) are set when the user picks the station on the list; null until then.
 *
 * Trips (0.3): a trip is the readings without a pause longer than GAP_MS (the car switched off: the app only runs
 * while the head unit does). A trip is closed at the first reading after the pause, from its last kept values:
 *   { start, end, km, litres, eur, how } - litres from the real consumption (summary().l100) when known, else from
 *   the tank gauge (only when it fell by 1 l or more); eur at the newest refuel's price. Kept in state.trips.
 *
 * Pure functions. Node 8: no ?., ?? or object spread.
 */

const RISE_L = 4;          // a rise this large is a refuel (the gauge moves 1-2 l on slopes)
const NEAR_KM = 5;         // ... read within this many km of the last reading
// 0.13.0: after a refuel the gauge keeps rising for a while, a little at a time (car, Dec 17: 27 l put in, 18 l seen):
// every rise over the refuel's level within SETTLE_KM of it is added to it (was: a rise of 1.5 l between two readings)
const SETTLE_KM = 15, SETTLE_L = 0.5;
const MAX_KEEP = 200;
const MIN_KM = 20;         // a consumption over fewer km is not shown (the gauge's error)
const GAP_MS = 10 * 60 * 1000;   // a pause this long ends a trip
const TRIP_MIN_KM = 0.5, MAX_TRIPS = 300;

function empty() { return { last: null, refuels: [], trip: null, trips: [] }; }

/** A plausible reading? (the car sends all-ones for "not known") */
function valid(km, level) {
    return typeof km === 'number' && typeof level === 'number' && km > 0 && km < 2000000 && level >= 0 && level < 200;
}

/**
 * One reading of the car: updates state; returns 'new' (a refuel found), 'more' (added to the last one) or null.
 * now: ms (Date.now()). Trips: tripReading() first (it may close the one before a pause).
 */
function reading(state, km, level, now) {
    if (!valid(km, level)) return null;
    tripReading(state, km, level, now);
    const last = state.last;
    let what = null;
    if (last && km >= last.km && km - last.km <= NEAR_KM) {
        const rise = level - last.level;
        const prev = state.refuels.length ? state.refuels[state.refuels.length - 1] : null;
        if (prev && km - prev.km <= SETTLE_KM && level >= prev.after + SETTLE_L && rise > 0) {
            prev.gauge = round1((prev.gauge || prev.litres) + (level - prev.after));
            if (!prev.paid) prev.litres = prev.gauge;
            prev.after = level;
            what = 'more';
        } else if (rise >= RISE_L) {
            state.refuels.push({ at: now, km: km, litres: round1(rise), before: last.level, after: level, price: null, where: null });
            if (state.refuels.length > MAX_KEEP) state.refuels.shift();
            what = 'new';
        }
    }
    state.last = { km: km, level: level, at: now };
    return what;
}

/** The newest refuel still without a price (the user hasn't said where), or null. */
function pending(state) {
    const r = state.refuels.length ? state.refuels[state.refuels.length - 1] : null;
    return r && r.price === null && !r.skipped ? r : null;
}

/** The station of the newest refuel: price EUR/l, where text. */
function setStation(state, price, where) {
    const r = pending(state);
    if (!r) return false;
    r.price = price; r.where = where || null;
    if (r.paid) { r.litres = round1(r.paid / price); fillAfter(r); }
    return true;
}

/**
 * 0.13.0: what the newest refuel cost (EUR, from the phone: "pieno 50"): the litres follow from it and the price
 * (the gauge's own figure stays in gauge). Returns the refuel, or null when there is none.
 */
function setPaid(state, eur, price) {
    let r = state.refuels.length ? state.refuels[state.refuels.length - 1] : null;
    if (!(eur > 0)) return null;
    // 0.14.2: no refuel seen (or the newest is over 3 days old: this one wasn't seen, e.g. the diary not written) and
    // the price said: the refuel is added at the last reading, its litres from what it cost
    if ((!r || (state.last && state.last.at - r.at > 3 * 86400000)) && price > 0 && state.last) {
        const litres = round1(eur / price), lv = state.last.level;
        r = { at: state.last.at, km: state.last.km, litres: litres, before: round1(Math.max(0, lv - litres)), after: lv, manual: true };
        state.refuels.push(r);
    }
    if (!r) return null;
    if (price > 0) { r.price = price; if (!r.where) r.where = 'dal telefono'; }    // 0.13.1: the price said with it
    if (!r.gauge) r.gauge = r.litres;
    r.paid = Math.round(eur * 100) / 100;
    if (r.price) { r.litres = round1(r.paid / r.price); fillAfter(r); }
    return r;
}
/** the level after a paid refuel: at least what was there plus what went in (the gauge may not have caught up),
 * at most a 50 l tank: the next leg's consumption starts from it */
function fillAfter(r) {
    if (typeof r.before === 'number') r.after = round1(Math.min(50, Math.max(r.after, r.before + r.litres)));
}
function skip(state) { const r = pending(state); if (r) r.skipped = true; return !!r; }
function undo(state) { return state.refuels.pop() || null; }

/** Consumption for refuel i (from refuel i-1): { km, used, l100 } or null. */
function leg(state, i) {
    const a = state.refuels[i - 1], b = state.refuels[i];
    if (!a || !b) return null;
    const km = b.km - a.km, used = a.after - b.before;
    if (km < MIN_KM || used <= 0) return null;
    return { km: km, used: round1(used), l100: Math.round(used / km * 1000) / 10 };
}

/**
 * The summary: { count, l100 (the mean over every leg, weighted by km), lastL100, eurKm, month: { litres, eur },
 * avgPrice } - null where not known. now: ms, for "this month".
 */
function summary(state, now) {
    const rs = state.refuels;
    let km = 0, used = 0, lastL100 = null;
    for (let i = 1; i < rs.length; i++) {
        const l = leg(state, i);
        if (l) { km += l.km; used += l.used; lastL100 = l.l100; }
    }
    let pl = 0, pe = 0;
    rs.forEach((r) => { if (r.price) { pl += r.litres; pe += r.litres * r.price; } });
    const avgPrice = pl ? pe / pl : null;
    const l100 = km >= MIN_KM ? Math.round(used / km * 1000) / 10 : null;
    const d = new Date(now), y = d.getFullYear(), m = d.getMonth();
    let ml = 0, me = 0;
    rs.forEach((r) => {
        const t = new Date(r.at);
        if (t.getFullYear() === y && t.getMonth() === m) { ml += r.litres; if (r.price) me += r.litres * r.price; }
    });
    return {
        count: rs.length, l100: l100, lastL100: lastL100,
        eurKm: l100 !== null && avgPrice !== null ? Math.round(l100 / 100 * avgPrice * 1000) / 1000 : null,
        month: { litres: round1(ml), eur: Math.round(me * 100) / 100 },
        avgPrice: avgPrice !== null ? Math.round(avgPrice * 1000) / 1000 : null,
    };
}

function round1(x) { return Math.round(x * 10) / 10; }

/** The price to cost a trip at: the newest refuel's with one, else null. */
function lastPrice(state) {
    for (let i = state.refuels.length - 1; i >= 0; i--) if (state.refuels[i].price) return state.refuels[i].price;
    return null;
}

/** Close the running trip (if it went somewhere): pushed to state.trips; returns it or null. */
function closeTrip(state) {
    const t = state.trip;
    state.trip = null;
    if (!t) return null;
    const km = Math.round((t.lastKm - t.startKm) * 10) / 10;
    if (!(km >= TRIP_MIN_KM)) return null;
    const sm = summary(state, t.lastAt);
    let litres = null, how = null;
    // 0.14.0: the fuel the engine unit said it burned during the trip (burn.js), when it was read for most of it
    if (t.burned >= 0.05 && t.burnKm >= km * 0.6) { litres = t.burned; how = 'motore'; }
    else if (sm.l100 !== null) { litres = km * sm.l100 / 100; how = 'consumo reale'; }
    else if (t.startLevel - t.lastLevel >= 1) { litres = t.startLevel - t.lastLevel; how = 'serbatoio'; }
    const price = lastPrice(state);
    const trip = { start: t.startAt, end: t.lastAt, km: km, litres: litres === null ? null : Math.round(litres * 100) / 100,
        eur: litres !== null && price ? Math.round(litres * price * 100) / 100 : null, how: how };
    state.trips = state.trips || [];
    state.trips.push(trip);
    if (state.trips.length > MAX_TRIPS) state.trips.shift();
    addDay(state, trip);
    return trip;
}

/**
 * 0.14.0: fuel burned now, from the engine unit (burn.js): litres over the km driven meanwhile (km: the odometer's
 * step, 0 at a standstill). Added to the running trip; nothing without one.
 */
function burn(state, litres, km) {
    const t = state.trip;
    if (!t || !(litres >= 0)) return;
    t.burned = Math.round(((t.burned || 0) + litres) * 10000) / 10000;
    t.burnKm = Math.round(((t.burnKm || 0) + (km > 0 ? km : 0)) * 1000) / 1000;
}

/* ---------------- 0.14.0: days, and the statistics on them ---------------- */
const MAX_DAYS = 800;
const dayKey = (ms) => { const d = new Date(ms); return d.getFullYear() + '-' + ('0' + (d.getMonth() + 1)).slice(-2) + '-' + ('0' + d.getDate()).slice(-2); };
/** A closed trip into its day (the day it started): km, litres (when known), eur (when known), trips. */
function addDay(state, trip) {
    state.days = state.days || {};
    const k = dayKey(trip.start), d = state.days[k] || (state.days[k] = { km: 0, l: 0, eur: 0, n: 0 });
    d.km = round1(d.km + trip.km); d.n++;
    if (trip.litres !== null) d.l = Math.round((d.l + trip.litres) * 100) / 100;
    if (trip.eur !== null) d.eur = Math.round((d.eur + trip.eur) * 100) / 100;
    const keys = Object.keys(state.days);
    if (keys.length > MAX_DAYS) keys.sort().slice(0, keys.length - MAX_DAYS).forEach((x) => { delete state.days[x]; });
}
/** Days from the trips kept, for a diary made before 0.14 (once: when state.days is missing). */
function backfillDays(state) {
    if (state.days) return false;
    state.days = {};
    (state.trips || []).forEach((t) => addDay(state, t));
    return true;
}
/** The sum of the days from..to (ms, both included, by calendar day): { km, l, eur, n, days } */
function sumDays(state, from, to) {
    const a = dayKey(from), b = dayKey(to), r = { km: 0, l: 0, eur: 0, n: 0, days: 0 };
    Object.keys(state.days || {}).forEach((k) => {
        if (k < a || k > b) return;
        const d = state.days[k];
        r.km += d.km; r.l += d.l; r.eur += d.eur; r.n += d.n; r.days++;
    });
    r.km = round1(r.km); r.l = Math.round(r.l * 100) / 100; r.eur = Math.round(r.eur * 100) / 100;
    return r;
}
/**
 * The statistics (now: ms): today, week (from Monday), month, year, each { km, l, eur, n, l100 } with prev: the same
 * stretch of the period before (last week to the same weekday, last month to the same day, last year to the same
 * date); avgDay: this month's eur over its days so far; last7: the last 7 days, newest first [{ key, km, l, eur }].
 */
function stats(state, now) {
    const DAY = 86400000, d = new Date(now), y = d.getFullYear(), m = d.getMonth(), dd = d.getDate();
    const start = (yy, mm, day) => new Date(yy, mm, day).getTime();
    const wd = (d.getDay() + 6) % 7;                        // 0 = Monday
    const l100 = (r) => (r.km >= 20 && r.l > 0 ? Math.round(r.l / r.km * 1000) / 10 : null);
    const pack = (r, p) => Object.assign(r, { l100: l100(r), prev: p || null });
    const today = sumDays(state, now, now);
    const wk0 = start(y, m, dd - wd), week = sumDays(state, wk0, now), weekP = sumDays(state, wk0 - 7 * DAY, now - 7 * DAY);
    const mon = sumDays(state, start(y, m, 1), now);
    const pmDays = new Date(y, m, 0).getDate();
    const monP = sumDays(state, start(y, m - 1, 1), start(y, m - 1, Math.min(dd, pmDays)));
    const year = sumDays(state, start(y, 0, 1), now), yearP = sumDays(state, start(y - 1, 0, 1), start(y - 1, m, dd));
    const last7 = [];
    for (let i = 0; i < 7; i++) {
        const t = start(y, m, dd - i), k = dayKey(t), x = (state.days || {})[k];
        last7.push({ key: k, at: t, km: x ? x.km : 0, l: x ? x.l : 0, eur: x ? x.eur : 0 });
    }
    return { today: pack(today), week: pack(week, weekP), month: pack(mon, monP), year: pack(year, yearP),
        avgDay: Math.round(mon.eur / dd * 100) / 100, last7: last7 };
}

/** A reading for the trips: a pause longer than GAP_MS (or the odometer going back) ends the trip before it. */
function tripReading(state, km, level, now) {
    let closed = null;
    const t = state.trip;
    if (t && (now - t.lastAt > GAP_MS || km < t.lastKm)) closed = closeTrip(state);
    if (!state.trip) state.trip = { startAt: now, startKm: km, startLevel: level, lastAt: now, lastKm: km, lastLevel: level };
    else {
        state.trip.lastAt = now; state.trip.lastKm = km;
        // a refuel during the trip: the gauge's fall is counted from after it
        if (level > state.trip.lastLevel + RISE_L) state.trip.startLevel = level - (state.trip.startLevel - state.trip.lastLevel);
        state.trip.lastLevel = level;
    }
    if (closed) state.lastClosed = closed;
    return closed;
}

/** The running trip as closeTrip() would give it, without closing it (null when it went nowhere yet). */
function tripPreview(state) {
    const t = state.trip;
    if (!t) return null;
    const keep = { trip: state.trip, trips: state.trips, lastClosed: state.lastClosed };
    const copy = { last: state.last, refuels: state.refuels, trip: Object.assign({}, t), trips: [] };
    const r = closeTrip(copy);
    state.trip = keep.trip; state.trips = keep.trips; state.lastClosed = keep.lastClosed;
    return r;
}

/** Trips this month: { count, km, eur } (eur over the trips with a cost). */
function tripsMonth(state, now) {
    const d = new Date(now), y = d.getFullYear(), m = d.getMonth();
    let count = 0, km = 0, eur = 0;
    (state.trips || []).forEach((t) => {
        const s = new Date(t.start);
        if (s.getFullYear() === y && s.getMonth() === m) { count++; km += t.km; if (t.eur) eur += t.eur; }
    });
    return { count: count, km: Math.round(km * 10) / 10, eur: Math.round(eur * 100) / 100 };
}

module.exports = { burn, stats, backfillDays, sumDays, dayKey, setPaid, empty, valid, reading, pending, setStation, skip, undo, leg, summary, closeTrip, tripReading, tripsMonth, tripPreview, lastPrice, RISE_L, NEAR_KM, MIN_KM, GAP_MS };
