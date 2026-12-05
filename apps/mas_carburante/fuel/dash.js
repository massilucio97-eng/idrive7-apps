'use strict';
/**
 * dash.js - Carburante's main page, drawn (0.12.0): it replaces the HMI list of 0.11.
 *
 *   left    your car: range with the tank's bar, real km/l, this month's spending and €/km, the last trip
 *   centre  the stations: brand badge, price, the real cost of a full tank road included, "conviene" on the best;
 *           tap one to select it, "Portami lì" sends it to the phone (Waze); a refuel found: tap where you filled up
 *   right   the zone's median price over 7 or 14 days, the advice (rising: fill up, falling: wait), the weather,
 *           and the buttons to the other pages (Diario, Telefono, Officina, Aggiorna)
 *
 * draw(cv, A, vm, ui): cv the kit's canvas (logical px), A the area (kit/fullscreen.js area()), vm what to show
 * (main.js view()), ui { btn(cv, key, x, y, w, h, fn, r), act(name, arg) }. Node 8: no ?., ?? or object spread.
 */

const C = {
    bg: '#0b0d12', card: '#151925', card2: '#1f2536', line: '#262b3a', text: '#e8eaf0', grey: '#8a92a6', dim: '#5b6275',
    accent: '#2f7df6', green: '#5DCAA5', greenText: '#9FE1CB', greenBg: '#123129', amber: '#FAC775', red: '#F0997B', redBg: '#3a2119',
};
const BRANDS = [
    // [match, short, background, text]
    [/^q8|kuwait/i, 'Q8', '#FAC775', '#412402'],
    [/^ip\b|^api|italiana petroli/i, 'IP', '#E24B4A', '#ffffff'],
    [/eni|agip/i, 'EG', '#378ADD', '#ffffff'],
    [/esso/i, 'ES', '#888780', '#ffffff'],
    [/tamoil/i, 'TS', '#5DCAA5', '#04342C'],
    [/shell/i, 'SH', '#EF9F27', '#412402'],
    [/total|erg/i, 'TE', '#D4537E', '#ffffff'],
    [/repsol/i, 'RE', '#D85A30', '#ffffff'],
    [/beyfin/i, 'BY', '#7F77DD', '#ffffff'],
    [/costco|carrefour|conad|coop|esselunga|auchan/i, 'GD', '#639922', '#ffffff'],
];
function brandOf(name) {
    const n = String(name || '');
    for (let i = 0; i < BRANDS.length; i++) if (BRANDS[i][0].test(n)) return { t: BRANDS[i][1], bg: BRANDS[i][2], fg: BRANDS[i][3] };
    const w = n.replace(/[^A-Za-z ]/g, '').trim();
    return { t: w ? w.slice(0, 2).toUpperCase() : 'PB', bg: '#3a4152', fg: C.text };
}

/*
 * Fonts: Inter (OFL, as IPTV: data/fonts, registered by main.js and set here with setFonts) has the accents the
 * Italian needs but no € or arrows; the kit's own fonts have those and no accents. T() draws a string in runs, each
 * character in a font that has it.
 */
const F = { b: { font: 'bold', literal: true }, m: { font: 'label', literal: true } };
const KIT = { cl_bold: 'bold', cl_med: 'label' };
function setFonts(b, m) { F.b.font = b; F.m.font = m; }
const ODD = /[€]/;
function runsOf(s, o) {
    const font = o.font, kit = KIT[font];
    if (!kit || !ODD.test(s)) return [{ t: s, font }];
    const out = [];
    for (const ch of s) {
        const f = ODD.test(ch) ? kit : font, last = out[out.length - 1];
        if (last && last.font === f) last.t += ch; else out.push({ t: ch, font: f });
    }
    return out;
}
function TW(cv, s, size, o) {
    return runsOf(String(s), o).reduce((a, r) => a + cv.textWidth(r.t, size, { font: r.font, literal: true }), 0);
}
function T(cv, s, x, y, size, c, o) {
    s = String(s);
    const rs = runsOf(s, o);
    if (rs.length === 1) return cv.text(s, x, y, size, c, o);
    const w = TW(cv, s, size, o);
    let px = o.align === 'center' ? x - w / 2 : o.align === 'right' ? x - w : x;
    rs.forEach((r) => { cv.text(r.t, px, y, size, c, { font: r.font, literal: true }); px += cv.textWidth(r.t, size, { font: r.font, literal: true }); });
    return w;
}
const withAlign = (o, a) => ({ font: o.font, literal: true, align: a });

function fit(cv, s, size, w, o) {
    s = String(s == null ? '' : s);
    if (TW(cv, s, size, o) <= w) return s;
    while (s.length > 1 && TW(cv, s + '…', size, o) > w) s = s.slice(0, -1);
    return s + '…';
}

function label(cv, s, x, y) { T(cv, String(s).toUpperCase(), x, y, 14, C.grey, F.b); }

function draw(cv, A, vm, ui) {
    const gap = 16, x0 = A.x, y0 = A.y + 6, h = A.bottom - y0;
    const wl = Math.round((A.w - 2 * gap) * 0.26), wr = Math.round((A.w - 2 * gap) * 0.29), wc = A.w - 2 * gap - wl - wr;
    const xl = x0, xc = xl + wl + gap, xr = xc + wc + gap;
    cv.fillRect(0, 0, cv.w, cv.h + (cv.extra || 0), C.bg);
    left(cv, xl, y0, wl, h, vm, ui);
    centre(cv, xc, y0, wc, h, vm, ui);
    right(cv, xr, y0, wr, h, vm, ui);
}

/* ---------- left: the car ---------- */
function left(cv, x, y, w, h, vm, ui) {
    label(cv, 'Autonomia', x + 2, y + 14);
    let cy = y + 26;
    const ch = 122;
    cv.roundRect(x, cy, w, ch, 16, C.card);
    const low = vm.rangeLow;
    T(cv, vm.range !== null ? String(vm.range) : '—', x + 18, cy + 58, 50, low ? C.red : C.text, F.b);
    if (vm.range !== null) T(cv, 'km', x + 24 + TW(cv, String(vm.range), 50, F.b), cy + 58, 20, C.grey, F.m);
    const bw = w - 36, pct = Math.max(0, Math.min(1, vm.tankPct || 0));
    cv.roundRect(x + 18, cy + 74, bw, 10, 5, C.line);
    if (vm.tankPct !== null) cv.roundRect(x + 18, cy + 74, Math.max(10, Math.round(bw * pct)), 10, 5, low ? C.red : C.green);
    T(cv, fit(cv, vm.tankLine, 16, w - 36, F.m), x + 18, cy + 108, 16, C.grey, F.m);
    cy += ch + 12;
    if (vm.workshop) {
        cv.roundRect(x, cy, w, h - (cy - y), 16, C.redBg);
        T(cv, 'Modalità officina', x + 18, cy + 36, 22, C.amber, F.b);
        wrap(cv, 'I tuoi viaggi e le spese sono nascosti finché non torni.', x + 18, cy + 66, w - 36, 16, C.text, F.m, 3);
        return;
    }
    const mh = 74;
    cv.roundRect(x, cy, w, mh, 16, C.card);
    const half = (w - 36) / 2;
    T(cv, vm.monthLabel.toUpperCase(), x + 18, cy + 26, 13, C.grey, F.b);
    T(cv, vm.monthEur, x + 18, cy + 58, 24, C.text, F.b);
    T(cv, '€/KM', x + 18 + half, cy + 26, 13, C.grey, F.b);
    T(cv, vm.eurKm || '—', x + 18 + half, cy + 58, 24, C.text, F.b);
    cy += mh + 12;
    const th = Math.max(70, h - (cy - y));
    cv.roundRect(x, cy, w, th, 16, C.card);
    T(cv, 'ULTIMO VIAGGIO', x + 18, cy + 26, 13, C.grey, F.b);
    T(cv, fit(cv, vm.trip1, 18, w - 36, F.b), x + 18, cy + 54, 18, C.text, F.b);
    T(cv, fit(cv, vm.trip2, 15, w - 36, F.m), x + 18, cy + 78, 15, C.grey, F.m);
}

/* ---------- centre: the stations ---------- */
function centre(cv, x, y, w, h, vm, ui) {
    label(cv, vm.head, x + 2, y + 14);
    if (vm.when) T(cv, vm.when, x + w - 2, y + 14, 14, C.grey, withAlign(F.m, 'right'));
    let cy = y + 26;
    const btnH = 56, rowGap = 8, listBottom = y + h - btnH - 10;
    if (vm.pending) {
        const bh = 52;
        cv.roundRect(x, cy, w, bh, 12, '#2b2410');
        T(cv, fit(cv, vm.pending, 16, w - 150, F.b), x + 16, cy + 32, 16, C.amber, F.b);
        cv.roundRect(x + w - 112, cy + 9, 100, 34, 10, C.card2);
        T(cv, 'Salta', x + w - 62, cy + 32, 16, C.text, withAlign(F.b, 'center'));
        ui.btn(cv, 'skip', x + w - 112, cy + 9, 100, 34, () => ui.act('skip'), 10);
        cy += bh + rowGap;
    }
    const rows = vm.stations, rowH = 66;
    const fitRows = Math.max(1, Math.floor((listBottom - cy + rowGap) / (rowH + rowGap)));
    if (!rows.length) {
        cv.roundRect(x, cy, w, listBottom - cy, 16, C.card);
        wrap(cv, vm.empty, x + 24, cy + 48, w - 48, 20, C.grey, F.m, 4);
    }
    const page = Math.min(vm.page, Math.max(0, Math.ceil(rows.length / fitRows) - 1));
    rows.slice(page * fitRows, page * fitRows + fitRows).forEach((s, k) => {
        const i = page * fitRows + k, ry = cy + k * (rowH + rowGap), sel = i === vm.sel;
        cv.roundRect(x, ry, w, rowH, 12, sel ? C.card2 : C.card);
        if (sel) cv.strokeRoundRect(x, ry, w, rowH, 12, 2.5, C.accent);
        if (i === 0 && vm.bestTag) cv.roundRect(x, ry + 8, 4, rowH - 16, 2, C.green);
        const b = brandOf(s.brand);
        cv.roundRect(x + 14, ry + 13, 40, 40, 9, b.bg);
        T(cv, b.t, x + 34, ry + 40, 16, b.fg, withAlign(F.b, 'center'));
        const tx = x + 66, pw = 110, tw = w - (tx - x) - pw - 14;
        let name = s.title;
        const tagW = i === 0 && vm.bestTag ? 96 : 0;
        name = fit(cv, name, 18, tw - tagW, F.b);
        T(cv, name, tx, ry + 28, 18, C.text, F.b);
        if (tagW) {
            const nx = tx + TW(cv, name, 18, F.b) + 10;
            cv.roundRect(nx, ry + 11, 86, 22, 7, C.greenBg);
            T(cv, 'conviene', nx + 43, ry + 27, 14, C.green, withAlign(F.b, 'center'));
        }
        T(cv, fit(cv, s.sub, 15, tw, F.m), tx, ry + 52, 15, C.grey, F.m);
        T(cv, s.price, x + w - 16, ry + 32, 24, C.text, withAlign(F.b, 'right'));
        T(cv, s.mode, x + w - 16, ry + 54, 14, C.grey, withAlign(F.m, 'right'));
        ui.btn(cv, 'st' + i, x, ry, w, rowH, () => ui.act('select', i), 12);
    });
    // the buttons
    const by = y + h - btnH, more = rows.length > fitRows;
    const gw = more ? Math.round(w * 0.64) : w;
    const go = rows.length && !vm.pending;
    cv.roundRect(x, by, gw, btnH, 14, go ? C.accent : C.card);
    T(cv, vm.goLabel, x + gw / 2, by + 36, 20, go ? '#ffffff' : C.dim, withAlign(F.b, 'center'));
    if (go) ui.btn(cv, 'go', x, by, gw, btnH, () => ui.act('go'), 14);
    if (more) {
        const mx = x + gw + 10, mw = w - gw - 10, pages = Math.ceil(rows.length / fitRows);
        cv.roundRect(mx, by, mw, btnH, 14, C.card);
        T(cv, 'Altri ' + (page + 1) + '/' + pages, mx + mw / 2, by + 36, 18, C.text, withAlign(F.b, 'center'));
        ui.btn(cv, 'more', mx, by, mw, btnH, () => ui.act('more', pages), 14);
    }
    if (vm.status) {
        const sw = Math.min(w, TW(cv, vm.status, 15, F.m) + 30);
        cv.roundRect(x + (w - sw) / 2, by - 40, sw, 30, 15, '#202a40');
        T(cv, fit(cv, vm.status, 15, w - 30, F.m), x + w / 2, by - 20, 15, C.text, withAlign(F.m, 'center'));
    }
}

/* ---------- right: prices, weather, the other pages ---------- */
function right(cv, x, y, w, h, vm, ui) {
    label(cv, 'Prezzo medio zona', x + 2, y + 14);
    [7, 14].forEach((d, i) => {
        const bx = x + w - 104 + i * 54, on = vm.days === d;
        cv.roundRect(bx, y - 2, 48, 24, 7, on ? C.line : C.bg);
        T(cv, d + ' g', bx + 24, y + 15, 14, on ? C.text : C.grey, withAlign(F.b, 'center'));
        ui.btn(cv, 'days' + d, bx, y - 2, 48, 24, () => ui.act('days', d), 7);
    });
    let cy = y + 26;
    const gh = 150;
    cv.roundRect(x, cy, w, gh, 16, C.card);
    chart(cv, x + 14, cy + 14, w - 28, gh - 28, vm.series);
    cy += gh + 10;
    const t = vm.trend;
    const ah = 44, col = t && t.kind === 'up' ? [C.redBg, C.red] : t && t.kind === 'down' ? [C.greenBg, C.greenText] : [C.card, C.grey];
    cv.roundRect(x, cy, w, ah, 12, col[0]);
    let ax = x + 14;
    if (t && (t.kind === 'up' || t.kind === 'down')) {       // the kit's fonts draw no arrows: a small triangle
        const m = cy + ah / 2, d = t.kind === 'up' ? -1 : 1;
        cv.quad([[ax, m - 6 * d], [ax + 14, m - 6 * d], [ax + 7, m + 6 * d], [ax + 7, m + 6 * d]], col[1]);   // quad: the GPU recorder has no triangle()
        ax += 24;
    }
    T(cv, fit(cv, vm.advice, 16, w - (ax - x) - 14, F.b), ax, cy + 28, 16, col[1], F.b);
    cy += ah + 10;
    const nb = vm.nav, bh = 44, rows = Math.ceil(nb.length / 2), navTop = y + h - rows * bh - (rows - 1) * 8;
    const mh = navTop - 10 - cy;
    if (mh >= 50) {
        cv.roundRect(x, cy, w, mh, 12, C.card);
        T(cv, 'METEO', x + 14, cy + 22, 13, C.grey, F.b);
        T(cv, fit(cv, vm.meteo, 16, w - 28, F.m), x + 14, cy + Math.min(mh - 12, 46), 16, C.text, F.m);
        // the sources' licences ask for the credit (IODL 2.0, CC BY 4.0)
        if (mh >= 110) T(cv, fit(cv, 'Prezzi: MIMIT, Osservaprezzi (IODL 2.0) · Meteo: Open-Meteo', 12, w - 28, F.m), x + 14, cy + mh - 14, 12, C.dim, F.m);
    }
    const bw = (w - 8) / 2;
    nb.forEach((b, i) => {
        const bx = x + (i % 2) * (bw + 8), by = navTop + Math.floor(i / 2) * (bh + 8);
        cv.roundRect(bx, by, bw, bh, 12, b.on ? '#3a2a12' : C.card);
        T(cv, b.label, bx + bw / 2, by + 28, 16, b.on ? C.amber : C.text, withAlign(F.b, 'center'));
        ui.btn(cv, 'nav' + b.key, bx, by, bw, bh, () => ui.act('nav', b.key), 12);
    });
}

function chart(cv, x, y, w, h, series) {
    const v = (series || []).map((p) => p[1]);
    if (v.length < 2) {
        wrap(cv, 'Raccolgo i prezzi di ogni giorno: il grafico compare da domani.', x, y + 40, w, 16, C.grey, F.m, 3);
        return;
    }
    let mn = Math.min.apply(null, v), mx = Math.max.apply(null, v);
    if (mx - mn < 0.01) { mn -= 0.005; mx += 0.005; }
    const top = y + 18, bot = y + h - 4, X = (i) => x + i * (w - 6) / (v.length - 1), Y = (p) => top + (mx - p) / (mx - mn) * (bot - top);
    [0, 0.5, 1].forEach((f) => cv.fillRect(x, Math.round(top + f * (bot - top)), w, 1, C.line));
    const pts = v.map((p, i) => [X(i), Y(p)]);
    const up = v[v.length - 1] > v[0] + 0.004, colour = up ? C.red : C.green;
    if (cv.fillUnder) cv.fillUnder(pts, bot, up ? '#F0997B24' : '#5DCAA524');
    cv.polyline(pts, 3, colour);
    const last = pts[pts.length - 1];
    cv.circle(last[0], last[1], 5, colour);
    T(cv, String(mx.toFixed(3)).replace('.', ','), x, y + 12, 13, C.grey, F.m);
    T(cv, String(v[v.length - 1].toFixed(3)).replace('.', ','), x + w, Math.min(bot - 8, last[1] + 22), 14, up ? C.red : C.greenText, withAlign(F.b, 'right'));
}

function wrap(cv, s, x, y, w, size, c, o, maxLines) {
    const words = String(s || '').split(/\s+/);
    let line = '', n = 0;
    for (let i = 0; i < words.length; i++) {
        const t = line ? line + ' ' + words[i] : words[i];
        if (TW(cv, t, size, o) > w && line) {
            T(cv, line, x, y + n * (size + 6), size, c, o);
            n++; line = words[i];
            if (n >= (maxLines || 9)) return;
        } else line = t;
    }
    if (line) T(cv, n + 1 >= (maxLines || 9) ? fit(cv, line, size, w, o) : line, x, y + n * (size + 6), size, c, o);
}

module.exports = { draw, brandOf, setFonts, C };
