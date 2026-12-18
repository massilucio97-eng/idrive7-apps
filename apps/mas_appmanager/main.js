'use strict';
/**
 * Gestione app (mas_appmanager): Aref's App Manager (arefahmad/idrive7-apps, MIT) in Italian, its names from the
 * Store's own record instead of Aref's homelab: /var/opt/mgu-deploy/state.json (mgu-deploy writes it 0644) holds
 * { apps: { <id>: { uid, version } } } for every app the Store installed; the title from TITLES, else the id.
 * BMW's own apps aren't in it: they stay "App BMW", locked. The Store itself and this app are locked too.
 * 1.1.0: iDrive Monitor (JustAnotherPU/mgu-apps, MIT) merged in: CPU, free memory, the apps' memory against their cap
 * (nodejs.slice cgroup) and swap at the top of the page, sampled every 10 s from the start of the head unit (the app
 * starts with it); a short spell (CPU >= 90 % 30 s, free memory < 500 MB, the apps near their cap) is kept with its time
 * and shown on the page (our kit has no BMW pop-up yet). At most one per 10 min, the next once all are back under.
 * apps.json in the data folder ({ "<uid>": { id, title, lock } }) still adds or overrides names, as Aref's.
 *
 * Aref's notes:
 * App Manager: every app running on the head unit, biggest first, with its memory and CPU, and Close for the Store
 * apps (Aref, Dec 1: "an app that allows me to close any app easily").
 *
 * BMW's own app controller (OAPController, the one the platform starts and stops apps with) is the only way in:
 *   getMemoryAndCPUStatus -> [{ appHandle, memory, cpuUsage }]   what runs
 *   getAppHandle(uid)     -> appHandle                            which app is which (an app's uid = its oap_<uid> folder)
 *   stopApp(appHandle, gracePeriod)                               closes it, the app given gracePeriod ms to finish
 * Apps can't read the other apps' folders, so their names come from the homelab: apps.json in the data folder
 * ({ "<uid>": { "id", "title", "lock" } }, made from the car's own app list by car_media_push.sh).
 * BMW's own apps, the Store and anything without a name are locked: no Close. Closing asks twice.
 * Every request and its answer go to apps.log in the data folder. Node 8 only; callbacks through guard().
 */
const fs = require('fs');
const path = require('path');
const mgu = require('./kit/mgu');
const FS = require('./kit/fullscreen');

const W = 1600, H = 520;
const IFACE = 'de.bmw.infotainment.telematic.oapcontroller.OAPController', INST = 'OAPControllerInst1';
const REFRESH_MS = 3000, ARM_MS = 4000, GRACE_MS = 5000, ROWS = 5;

/* ---------- iDrive Monitor's readings (JustAnotherPU/mgu-apps jap_sysmon, MIT) ---------- */
const CG = '/sys/fs/cgroup/memory/oap.slice/nodejs.slice/';
const SAMPLE_MS = 10000, COOLDOWN_MS = 10 * 60000;
// 1.1.1: the apps' limit as a share of their cap (cap 1000 MB on a 118i F40, Dec 18; iDrive Monitor had 1300 of 1500 MB)
const LIM = { cpu: 90, cpuN: 3, avail: 500, apps: 0.92 }, CLR = { cpu: 80, avail: 600, apps: 0.85 };
const MBY = 1048576;
const readNum = (f) => { try { return Number(fs.readFileSync(f, 'utf8').trim()); } catch (e) { return null; } };
function readSys() {
    const r = {};
    try {
        const c = fs.readFileSync('/proc/stat', 'utf8').split('\n')[0].trim().split(/\s+/).slice(1).map(Number);
        r.idle = c[3] + (c[4] || 0); r.total = c.reduce((a, b) => a + b, 0);
    } catch (e) { /* unreadable */ }
    try {
        const m = fs.readFileSync('/proc/meminfo', 'utf8'), kb = (k) => { const x = new RegExp('^' + k + ':\\s+(\\d+)', 'm').exec(m); return x ? Number(x[1]) : null; };
        r.avail = kb('MemAvailable') / 1024;
        r.swap = (kb('SwapTotal') - kb('SwapFree')) / 1024;
    } catch (e) { /* unreadable */ }
    const u = readNum(CG + 'memory.usage_in_bytes'), l = readNum(CG + 'memory.limit_in_bytes');
    r.apps = u === null ? null : u / MBY; r.cap = l === null ? null : l / MBY;
    r.fail = readNum(CG + 'memory.failcnt');
    return r;
}
class Gate {
    constructor() { this.prev = null; this.hot = 0; this.armed = true; this.lastAt = -Infinity; this.lastFail = null; this.last = {}; }
    feed(r, now) {
        let cpu = null;
        if (this.prev && r.total > this.prev.total) cpu = 100 * (1 - (r.idle - this.prev.idle) / (r.total - this.prev.total));
        if (r.total !== undefined) this.prev = { idle: r.idle, total: r.total };
        const failUp = this.lastFail !== null && r.fail !== null && r.fail > this.lastFail;
        if (r.fail !== null) this.lastFail = r.fail;
        this.last = { cpu: cpu, avail: r.avail, apps: r.apps, cap: r.cap, swap: r.swap };
        this.hot = cpu !== null && cpu >= LIM.cpu ? this.hot + 1 : 0;
        const why = [];
        if (this.hot >= LIM.cpuN) why.push('CPU ' + Math.round(cpu) + '%');
        if (r.avail !== null && r.avail < LIM.avail) why.push('memoria libera ' + Math.round(r.avail) + ' MB');
        if (r.apps !== null && r.cap > 0 && r.apps >= LIM.apps * r.cap) why.push('app ' + Math.round(r.apps) + ' di ' + Math.round(r.cap) + ' MB');
        else if (failUp) why.push('app al limite di memoria');
        const calm = (cpu === null || cpu < CLR.cpu) && (r.avail === null || r.avail > CLR.avail) && (r.apps === null || !(r.cap > 0) || r.apps < CLR.apps * r.cap) && !failUp;
        if (calm) this.armed = true;
        if (!why.length || !this.armed || now - this.lastAt < COOLDOWN_MS) return null;
        this.armed = false; this.lastAt = now;
        return why.join(', ');
    }
}

mgu.run({
    async start(ctx) {
        const { ui, log } = ctx;
        // Apple's dark look (as ETA Bar's): the kit paints the back column and the HMI's own picture in this black
        try {
            const base = require('./kit/themes').theme('m_tricolour');
            const DARK = Object.assign({}, base, { name: 'CarPlay', bg: '#000000', panelTop: '#1c1c1e', panelBottom: '#1c1c1e', panelEdge: '#38383a',
                track: '#2c2c2e', tick: '#636366', text: '#ffffff', dim: '#98989f', accent: '#0a84ff', accent2: '#64d2ff', ok: '#30d158', warn: '#ff9f0a',
                crit: '#ff453a', sel: '#0a84ff', selText: '#ffffff', marker: '#0a84ff', glow: '#0a84ff40', stripes: ['#0a84ff'] });
            if (ctx.setTheme) ctx.setTheme(() => DARK);
        } catch (e) { /* the kit's own theme */ }
        const guard = (name, fn) => function () {
            try { return fn.apply(this, arguments); } catch (e) { log.error('error in ' + name + ': ' + (e && e.stack || e)); return undefined; }
        };
        const FILE = path.join(ctx.dataDir, 'apps.log');
        const json = (v) => { try { return JSON.stringify(v); } catch (e) { return String(v); } };
        const note = (line) => {
            try { try { if (fs.statSync(FILE).size > 256 * 1024) fs.renameSync(FILE, FILE + '.1'); } catch (e) { /* */ } fs.appendFileSync(FILE, new Date().toISOString() + ' ' + line + '\n'); } catch (e) { /* */ }
            try { log.info(line); } catch (e) { /* */ }
        };
        note('start ' + (() => { try { return require('./kit/app-spec.json').version; } catch (e) { return 'dev'; } })());

        /* ---------- 1.1.0: the head unit's load, every 10 s from the start (iDrive Monitor) ---------- */
        const ALERTS = path.join(ctx.dataDir, 'avvisi.json');
        let alerts = [];
        try { alerts = JSON.parse(fs.readFileSync(ALERTS, 'utf8')) || []; } catch (e) { /* none yet */ }
        const gate = new Gate();
        const sample = guard('sample', () => {
            const why = gate.feed(readSys(), Date.now());
            if (!why) return;
            alerts.push({ at: Date.now(), why: why });
            alerts = alerts.slice(-10);
            note('iDrive short: ' + why);
            try { fs.writeFileSync(ALERTS, JSON.stringify(alerts)); } catch (e) { /* not kept */ }
        });
        sample();
        setInterval(sample, SAMPLE_MS);
        const view = new Gate();
        let sys = {};
        setInterval(guard('view', () => { if (ui.isVisible && ui.isVisible('MAIN')) { view.feed(readSys(), Date.now()); sys = view.last.cpu === null ? Object.assign({}, view.last, { cpu: gate.last.cpu }) : view.last; } }), 2000);

        /* ---------- the names (from the homelab) ---------- */
        let names = {}, namesAt = 0;
        const STATE = '/var/opt/mgu-deploy/state.json';
        const LOCKED = /^(robertn_store|mgu_store|iterio_store|store|mas_appmanager|aref_apps)$/;
        const TITLES = { mas_carburante: 'Carburante', mas_cockpit_plus: 'Cockpit+', id7_cockpit_plus: 'Cockpit+ (originale)', amn_iptv: 'IPTV',
            aurelm_myairplay: 'myAirPlay', mas_retrocamera: 'Retrocamera', amn_sideview: 'Side View', amn_hudlyrics: 'Testi sull\'HUD',
            robertn_waze_cluster: 'Mappe sul quadro', robertn_store: 'Store', mas_appmanager: 'Gestione app' };
        const pretty = (id) => TITLES[id] || String(id).replace(/^[a-z0-9]+_/, '').replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase());
        let stateAt = 0, stateNames = {}, extraAt = 0, extra = {};
        const loadNames = () => {
            try {
                const st = fs.statSync(STATE);
                if (st.mtimeMs !== stateAt) {
                    const apps = (JSON.parse(fs.readFileSync(STATE, 'utf8')) || {}).apps || {};
                    stateNames = {};
                    Object.keys(apps).forEach((id) => { const u = apps[id] && apps[id].uid; if (u) stateNames[u] = { id: id, title: pretty(id), lock: LOCKED.test(id) }; });
                    stateAt = st.mtimeMs; note('Store record: ' + Object.keys(stateNames).length + ' apps');
                }
            } catch (e) { if (stateAt !== -1) { stateAt = -1; note('Store record not readable: ' + e.message); } }
            try {
                const f = path.join(ctx.dataDir, 'apps.json'), st = fs.statSync(f);
                if (st.mtimeMs !== extraAt) { extra = JSON.parse(fs.readFileSync(f, 'utf8')) || {}; extraAt = st.mtimeMs; note('apps.json: ' + Object.keys(extra).length + ' apps'); }
            } catch (e) { /* none */ }
            names = Object.assign({}, stateNames, extra);
            namesAt = Date.now();
        };

        /* ---------- the controller ---------- */
        let ctl = null, ctlErr = null;
        ctx.signals.proxy(IFACE, INST).then((p) => { ctl = p; note('controller: connected'); refresh(); }, (e) => { ctlErr = e.message; note('controller: ' + e.message); });
        const call = (m, args) => ctx.signals.call(ctl, m, args || {}, 4000);
        const ok = (r, k) => { const e = r && r[k]; return e === undefined || e === 0 || e === 'NO_ERROR'; };
        let list = [], listAt = 0, listErr = null, handleOf = {}, busy = false;
        async function refresh() {
            if (!ctl || busy) return;
            busy = true;
            try {
                loadNames();
                const r = await call('getMemoryAndCPUStatus');
                if (!ok(r, 'GetMemoryAndCPUStatusError')) { listErr = String(r.GetMemoryAndCPUStatusError); note('getMemoryAndCPUStatus -> ' + json(r).slice(0, 300)); }
                else listErr = null;
                // which handle is which app: ask for each named uid's handle (once per run of that app)
                const running = (r && r.memCPUAppList) || [];
                const known = new Set(running.map((x) => x.appHandle));
                for (const uid of Object.keys(names)) {
                    const h0 = handleOf[uid];
                    if (h0 && known.has(h0)) continue;
                    try {
                        const g = await call('getAppHandle', { uid: Number(uid) });
                        if (ok(g, 'GetAppHandleError') && g.appHandle) handleOf[uid] = g.appHandle; else delete handleOf[uid];
                    } catch (e) { delete handleOf[uid]; }
                }
                const byHandle = {};
                Object.keys(handleOf).forEach((uid) => { byHandle[handleOf[uid]] = uid; });
                list = running.map((x) => {
                    const uid = byHandle[x.appHandle], n = uid ? names[uid] : null;
                    return { handle: x.appHandle, uid: uid, title: n ? n.title : 'App BMW (' + x.appHandle + ')', id: n ? n.id : null,
                        lock: !n || !!n.lock || LOCKED.test(n.id || ''), memKB: x.memory || 0, cpu: x.cpuUsage || 0 };
                }).sort((a, b) => b.memKB - a.memKB);
                listAt = Date.now();
            } catch (e) { listErr = e.message; note('refresh failed: ' + e.message); }
            busy = false;
        }
        setInterval(guard('refresh', () => { if (ui.isVisible && ui.isVisible('MAIN')) refresh(); }), REFRESH_MS);

        /* ---------- closing ---------- */
        let armed = null, toast = null, page = 0;
        const say = (text, tone) => { toast = { text: text, tone: tone, until: Date.now() + 6000 }; };
        async function close(a) {
            if (a.lock) return;
            if (!armed || armed.handle !== a.handle || Date.now() - armed.at > ARM_MS) { armed = { handle: a.handle, at: Date.now() }; return; }
            armed = null;
            note('stopApp ' + a.title + ' (uid ' + a.uid + ', handle ' + a.handle + ', ' + Math.round(a.memKB / 1024) + ' MB)');
            try {
                const r = await call('stopApp', { appHandle: a.handle, gracePeriod: GRACE_MS });
                note('stopApp -> ' + json(r));
                const e = r && r.StopAppError;
                if (ok(r, 'StopAppError')) say('Chiudo ' + a.title + '…', 'ok');
                else say(e === 'NOT_ALLOWED' || e === 2 ? 'L\'auto non permette di chiudere ' + a.title : 'Non riesco a chiudere ' + a.title + ' (' + e + ')', 'warn');
            } catch (err) { note('stopApp failed: ' + err.message); say('Non riesco a chiudere ' + a.title + ': ' + err.message, 'warn'); }
            setTimeout(refresh, GRACE_MS + 500);
        }
        ui.onClick('BTN_REFRESH', guard('refresh', () => { refresh(); }));

        /* ---------- 1.2.0: the export to the phone (every installed app: version, memory, CPU, disk) ---------- */
        const NET = require('./net'), net = NET.client(ctx.dataDir);
        let exporting = false;
        async function exportApps() {
            if (exporting) return;
            if (!net.online()) { say('Esporta: auto offline', 'warn'); return; }
            exporting = true; say('Preparo l\'elenco…', 'ok');
            try {
                await refresh();
                let apps = {};
                try { apps = (JSON.parse(fs.readFileSync(STATE, 'utf8')) || {}).apps || {}; } catch (e) { /* none */ }
                const carb = apps.mas_carburante && apps.mas_carburante.uid;
                const t = NET.topic(ctx.dataDir, carb);
                const byUid = {};
                list.forEach((a) => { if (a.uid) byUid[a.uid] = a; });
                const rows = Object.keys(apps).map((id) => {
                    const a = apps[id] || {}, run = byUid[a.uid], disk = a.uid ? NET.diskKB(a.uid) : null;
                    return { id: id, title: pretty(id), version: a.version || '?', uid: a.uid, run: run, disk: disk };
                }).sort((a, b) => ((b.run && b.run.memKB) || 0) - ((a.run && a.run.memKB) || 0));
                const bmw = list.filter((a) => !a.id);
                const s0 = sys.cpu !== undefined ? sys : gate.last, n0 = (v) => (v === null || v === undefined || isNaN(v) ? '--' : Math.round(v));
                const d = new Date();
                const lines = ['=== Gestione app · app installate · ' + d.toISOString() + ' ===', '',
                    'iDrive ora: CPU ' + n0(s0.cpu) + '%, memoria libera ' + n0(s0.avail) + ' MB, memoria app ' + n0(s0.apps) + ' di ' + n0(s0.cap) + ' MB, swap ' + n0(s0.swap) + ' MB',
                    'App dello Store installate: ' + rows.length + ', aperte ora: ' + rows.filter((r) => r.run).length, '',
                    'App | id | versione | memoria ora | CPU | spazio su disco'];
                rows.forEach((r) => lines.push([r.title, r.id, r.version, r.run ? mb(r.run.memKB) : 'chiusa', r.run ? r.run.cpu + '%' : '-',
                    r.disk === null ? 'n/d' : (r.disk >= 1024 ? (r.disk / 1024).toFixed(1) + ' MB' : r.disk + ' KB')].join(' | ')));
                if (bmw.length) { lines.push('', 'App BMW aperte:'); bmw.forEach((a) => lines.push(a.title + ' | ' + mb(a.memKB) + ' | ' + a.cpu + '%')); }
                if (alerts.length) { lines.push('', 'iDrive sotto sforzo (ultimi):'); alerts.forEach((al) => lines.push(new Date(al.at).toISOString() + ' ' + al.why)); }
                const st = await net.put('/' + t.topic + '-avvisi', lines.join('\n') + '\n', { title: 'App installate', message: 'Elenco delle app dell\'iDrive (resta scaricabile 3 ore): inoltralo per capire cosa alleggerire.',
                    filename: 'app-installate.txt', tags: 'page_facing_up' });
                note('export -> ' + st + ' (' + t.from + ')');
                say(st === 200 ? 'Elenco inviato al telefono: ntfy, canale ' + (t.from === 'carburante' ? 'avvisi di Carburante' : t.topic + '-avvisi') : 'Non inviato: HTTP ' + st, st === 200 ? 'ok' : 'warn');
                if (st === 200 && t.from !== 'carburante') toast.until = Date.now() + 30000;
            } catch (e) { note('export failed: ' + e.message); say('Non inviato: ' + e.message, 'warn'); }
            exporting = false;
        }
        ui.onClick('BTN_EXPORT', guard('export', () => { exportApps(); }));

        /* ---------- the screen ---------- */
        const fonts = require('./kit/fonts'), pack = require('./kit/pack');
        const F = { bold: 'bold', med: 'label' };
        try {
            const dirs = [path.join(__dirname, 'fonts'), path.join(__dirname, 'data', 'fonts')];
            const src = pack.open(dirs.find((d) => fs.existsSync(d + '.pack') || fs.existsSync(d)) || dirs[0]);
            if (fonts.register('am_bold', src.json('cl_bold.json'))) F.bold = 'am_bold';
            if (fonts.register('am_med', src.json('cl_med.json'))) F.med = 'am_med';
        } catch (e) { log.warn('fonts: ' + e.message); }
        FS.setup(ctx);
        const C = { bg: '#000000', tile: '#1c1c1e', tile2: '#2c2c2e', text: '#ffffff', dim: '#98989f', faint: '#636366', red: '#ff453a', green: '#30d158', amber: '#ff9f0a', blue: '#0a84ff' };
        const B = { font: F.bold, literal: true }, M = { font: F.med, literal: true };
        const mb = (kb) => (kb >= 1024 * 1024 ? (kb / 1024 / 1024).toFixed(1) + ' GB' : Math.round(kb / 1024) + ' MB');

        ctx.loop('MAIN', 2, guard('main', async () => {
            const cv = ctx.canvas(W, H), A = FS.area(cv);
            cv.fillRect(0, 0, W, H + (cv.extra || 0), C.bg);
            const x0 = A.x + 16, w0 = A.w - 32, y0 = A.y + 8;
            const total = list.reduce((s, a) => s + a.memKB, 0);
            cv.text('App aperte', x0, y0 + 40, 36, C.text, B);
            const sub = !ctl ? (ctlErr ? 'Gestore app: ' + ctlErr : 'Mi collego al gestore delle app…') : listErr ? 'L\'auto risponde: ' + listErr
                : list.length + ' app, ' + mb(total) + ' in tutto';
            cv.text(sub, x0 + w0, y0 + 40, 24, C.dim, Object.assign({ align: 'right' }, M));
            // 1.1.0: the head unit's load (iDrive Monitor), four tiles
            const s0 = sys.cpu !== undefined ? sys : gate.last, nn = (v) => (v === null || v === undefined || isNaN(v) ? '--' : String(Math.round(v)));
            const tiles = [['CPU', nn(s0.cpu) + '%', s0.cpu / 100, s0.cpu >= LIM.cpu], ['Memoria libera', nn(s0.avail) + ' MB', null, s0.avail < LIM.avail],
                ['Memoria app', nn(s0.apps) + ' / ' + nn(s0.cap) + ' MB', s0.apps / s0.cap, s0.cap > 0 && s0.apps >= LIM.apps * s0.cap], ['Swap', nn(s0.swap) + ' MB', null, false]];
            const tw = (w0 - 3 * 12) / 4, ty = y0 + 60;
            tiles.forEach((tl, i) => {
                const tx = x0 + i * (tw + 12);
                cv.roundRect(tx, ty, tw, 50, 14, C.tile);
                cv.text(tl[0], tx + 16, ty + 32, 18, C.dim, M);
                cv.text(tl[1], tx + tw - 16, ty + 33, 22, tl[3] ? C.amber : C.text, Object.assign({ align: 'right' }, B));
                if (tl[2] !== null && !isNaN(tl[2])) {
                    cv.roundRect(tx + 16, ty + 42, tw - 32, 4, 2, C.tile2);
                    cv.roundRect(tx + 16, ty + 42, Math.max(4, (tw - 32) * Math.max(0, Math.min(1, tl[2]))), 4, 2, tl[3] ? C.amber : C.blue);
                }
            });
            const rows = list.slice(page * ROWS, page * ROWS + ROWS), rh = 56, ry = y0 + 122, maxKB = Math.max(1, list.length ? list[0].memKB : 1);
            rows.forEach((a, i) => {
                const y = ry + i * (rh + 8);
                cv.roundRect(x0, y, w0, rh, 16, C.tile);
                cv.text(a.title, x0 + 22, y + 37, 24, a.lock ? C.dim : C.text, B);
                const bx = x0 + 560, bw = w0 - 560 - 380;
                cv.roundRect(bx, y + 24, bw, 10, 5, C.tile2);
                cv.roundRect(bx, y + 24, Math.max(10, bw * a.memKB / maxKB), 10, 5, a.memKB > 120 * 1024 ? C.amber : C.blue);
                cv.text(mb(a.memKB), x0 + w0 - 250, y + 37, 22, C.text, Object.assign({ align: 'right' }, B));
                cv.text(a.cpu + '%', x0 + w0 - 170, y + 37, 20, C.dim, Object.assign({ align: 'right' }, M));
                const kx = x0 + w0 - 150, kw = 136;
                if (a.lock) { cv.text('Bloccata', kx + kw / 2, y + 37, 20, C.faint, Object.assign({ align: 'center' }, M)); return; }
                const live = armed && armed.handle === a.handle && Date.now() - armed.at < ARM_MS;
                cv.roundRect(kx, y + 9, kw, 40, 20, live ? C.red : C.tile2);
                cv.text(live ? 'Ancora' : 'Chiudi', kx + kw / 2, y + 36, 20, live ? '#ffffff' : C.red, Object.assign({ align: 'center' }, B));
                FS.button(cv, 'close-' + a.handle, kx, y + 9, kw, 40, () => close(a), { r: 20, slop: 6 });
            });
            const pages = Math.max(1, Math.ceil(list.length / ROWS));
            if (page >= pages) page = pages - 1;
            const fy = ry + ROWS * (rh + 8) + 4;
            if (pages > 1) {
                [['prev', 'Indietro', page > 0, -1], ['next', 'Altre', page < pages - 1, 1]].forEach((b, i) => {
                    const bx = x0 + i * 200;
                    cv.roundRect(bx, fy, 184, 44, 22, b[2] ? C.tile2 : C.tile);
                    cv.text(b[1], bx + 92, fy + 30, 20, b[2] ? C.text : C.faint, Object.assign({ align: 'center' }, B));
                    if (b[2]) FS.button(cv, b[0], bx, fy, 184, 44, () => { page += b[3]; }, { r: 22 });
                });
                cv.text('Pagina ' + (page + 1) + ' di ' + pages, x0 + 420, fy + 30, 20, C.dim, M);
            }
            // 1.2.0: Esporta, the list to the phone
            const ex = x0 + 600;
            cv.roundRect(ex, fy, 220, 44, 22, exporting ? C.tile : C.tile2);
            cv.text(exporting ? 'Invio…' : 'Esporta', ex + 110, fy + 30, 20, C.blue, Object.assign({ align: 'center' }, B));
            FS.button(cv, 'export', ex, fy, 220, 44, () => exportApps(), { r: 22 });
            if (toast && Date.now() < toast.until) cv.text(toast.text, x0 + w0, fy + 30, 22, toast.tone === 'ok' ? C.green : C.amber, Object.assign({ align: 'right' }, B));
            else if (alerts.length && Date.now() - alerts[alerts.length - 1].at < 24 * 3600000) {
                const al = alerts[alerts.length - 1], d = new Date(al.at), hm = ('0' + d.getHours()).slice(-2) + ':' + ('0' + d.getMinutes()).slice(-2);
                cv.text('iDrive sotto sforzo alle ' + hm + ': ' + al.why, x0 + w0, fy + 30, 20, C.amber, Object.assign({ align: 'right' }, M));
            }
            else if (listAt) cv.text('Per riaprire un\'app, sceglila dal menu', x0 + w0, fy + 30, 20, C.faint, Object.assign({ align: 'right' }, M));
            await ui.image('MAIN_GFX', cv);
        }));
        refresh();
    },
});
