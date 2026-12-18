'use strict';
/**
 * Gestione app (mas_appmanager): Aref's App Manager (arefahmad/idrive7-apps, MIT) in Italian, its names from the
 * Store's own record instead of Aref's homelab: /var/opt/mgu-deploy/state.json (mgu-deploy writes it 0644) holds
 * { apps: { <id>: { uid, version } } } for every app the Store installed; the title from TITLES, else the id.
 * BMW's own apps aren't in it: they stay "App BMW", locked. The Store itself and this app are locked too.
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
const REFRESH_MS = 3000, ARM_MS = 4000, GRACE_MS = 5000, ROWS = 6;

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
            const rows = list.slice(page * ROWS, page * ROWS + ROWS), rh = 58, ry = y0 + 66, maxKB = Math.max(1, list.length ? list[0].memKB : 1);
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
            if (toast && Date.now() < toast.until) cv.text(toast.text, x0 + w0, fy + 30, 22, toast.tone === 'ok' ? C.green : C.amber, Object.assign({ align: 'right' }, B));
            else if (listAt) cv.text('Per riaprire un\'app, sceglila dal menu', x0 + w0, fy + 30, 20, C.faint, Object.assign({ align: 'right' }, M));
            await ui.image('MAIN_GFX', cv);
        }));
        refresh();
    },
});
