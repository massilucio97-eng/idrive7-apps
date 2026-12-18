'use strict';
/**
 * hub.js - several apps in one process (Car Hub, Dec 2026): each Store app costs the head unit ~60 MB just to run (Node
 * and BMW's SDK), so the background apps run together. Each keeps its own code, settings, data folder and log lines;
 * they share the screen, the car's signals and the cluster renderer. The hub's own page lists them as tiles; a tap opens
 * that app's page, the back pill (top left) returns to the tiles.
 *
 *   const hub = require('./kit/hub');
 *   mgu.run({ start: (ctx) => hub.start(ctx, [{ id: 'aref_eta', title: 'ETA Bar', icon: 'eta' }, ...]) });
 *
 * Each app is installed in its own folder (javascript/<id>/, kit/tools/build.py "hub"), keeps `require('./kit/...')`
 * (mapped to the shared kit here) and calls `require('./kit/mgu').run(app)` as on its own (hub_mgu.js takes it).
 * Its settings are the hub's, prefixed '<id>__' (build.py merges them); its data folder is <hub data>/<id>.
 *
 * Node 8: no ?., ?? or object spread.
 */
const fs = require('fs');
const path = require('path');
const Module = require('module');
const { listSheet } = require('./sheet');

const KIT = __dirname;
const JS = path.resolve(KIT, '..');                 // javascript/: the hub's app.js, kit/, and one folder per app
const START_MS = 5000;                              // an app's start() waited for at most this long (the others go on)
// Right after the head unit boots (uptime under BOOT_S), the apps that aren't needed at once wait until it settles
// (Dec 14: Car Hub started all five within 9 s while BMW was booting at load 14; Car Watch took 4.3 s, Cabin Light 2.6)
const BOOT_S = 120, LATE_APPS = ['aref_ambient'], LATE_GAP_MS = 4000;   // (not Car Watch: cold-start misfires are the ones that matter)
const uptimeS = () => { try { return parseFloat(require('fs').readFileSync('/proc/uptime', 'utf8')); } catch (e) { return 1e9; } };

let loading = null;                                 // the app whose main.js is being required (hub_mgu.js reads it)
const registered = {};                              // id -> the object it passed to mgu.run

/** The kit for every app's './kit/x', and hub_mgu.js for its './kit/mgu'. */
function hookRequire() {
    if (hookRequire.done) return;
    hookRequire.done = true;
    const orig = Module._resolveFilename;
    Module._resolveFilename = function (request, parent) {
        const from = parent && parent.filename ? parent.filename : '';
        if (typeof request === 'string' && request.indexOf('./kit/') === 0 && from.indexOf(JS + path.sep) === 0 && path.dirname(from) !== KIT &&
            path.dirname(path.dirname(from)) === JS) {
            const rest = request.slice(6);
            const target = rest === 'mgu' || rest === 'mgu.js' ? path.join(KIT, 'hub_mgu.js') : path.join(KIT, rest);
            arguments[0] = target;
        }
        return orig.apply(this, arguments);
    };
}

function take(impl) { if (loading) registered[loading] = impl; }

/** An app's view of the hub's settings: its own keys, without the '<id>.' prefix. */
function subSettings(settings, id) {
    const pre = id + '__', full = settings.schema || [];
    const schema = full.filter((s) => s.key.indexOf(pre) === 0).map((s) => Object.assign({}, s, { key: s.key.slice(pre.length) }));
    return {
        schema: schema,
        values: new Proxy({}, { get: (o, k) => settings.get(pre + String(k)) }),
        get: (k) => settings.get(pre + k),
        set: (k, v) => settings.set(pre + k, v),
        cycle: (k) => (settings.cycle ? settings.cycle(pre + k) : undefined),
        item: (k) => schema.find((s) => s.key === k),
        display: (k) => (settings.display ? settings.display(pre + k) : String(settings.get(pre + k))),
        onChange: (fn) => settings.onChange((k) => { if (typeof k === 'string' && k.indexOf(pre) === 0) fn(k.slice(pre.length)); else if (k === undefined) fn(k); }),
    };
}

/**
 * start(ctx, apps, opts): load each app, start it with its own context, run the hub's page. apps: [{ id, title,
 * draw(cv, x, y, s) (its tile picture, optional) }]. opts.drawHome(cv, apps, now): the tiles page (main.js draws it).
 */
async function start(ctx, apps, opts) {
    opts = opts || {};
    hookRequire();
    const log = ctx.log, ui = ctx.ui, mods = [];
    let active = null;                              // the app whose page is open, or null: the tiles
    const byId = {};
    apps.forEach((a) => {
        const m = {
            id: a.id, title: a.title, tile: a, loop: null, visible: [], theme: null, handlers: {}, clicks: {}, started: false, error: null,
        };
        byId[a.id] = m;
        mods.push(m);
    });

    const prefixLog = (id) => ({
        info: (s) => log.info('[' + id + '] ' + s),
        warn: (s) => log.warn('[' + id + '] ' + s),
        error: (s, e) => log.error('[' + id + '] ' + s, e),
        debug: (s) => (log.debug ? log.debug('[' + id + '] ' + s) : undefined),
    });
    const isActive = (m) => active === m;

    const subCtx = (m) => {
        const dir = path.join(ctx.dataDir, m.id);
        try { fs.mkdirSync(dir); } catch (e) { /* there */ }
        let spec = ctx.spec;
        try { spec = Object.assign({}, ctx.spec, JSON.parse(fs.readFileSync(path.join(JS, m.id, 'app-spec.json'), 'utf8'))); } catch (e) { /* the hub's */ }
        const settings = subSettings(ctx.settings, m.id);
        const sub = {
            app: ctx.app, log: prefixLog(m.id), spec: spec, dataDir: dir, display: ctx.display, signals: ctx.signals,
            remoteLog: ctx.remoteLog, settings: settings, controller: ctx.controller,
            // its page shows only while it's the open app; everything else (cluster layers, HUD, car signals) runs always
            ui: {
                onClick: (b, fn) => { (m.clicks[b] = m.clicks[b] || []).push(fn); },
                text: (b, t) => (isActive(m) ? ui.text(b, t) : Promise.resolve()),
                visible: (b, v) => (isActive(m) ? ui.visible(b, v) : Promise.resolve()),
                image: (n, cv) => (isActive(m) ? hubImage(n, cv) : Promise.resolve()),
                isVisible: (n) => isActive(m) && ui.isVisible(n),
                onVisible: (fn) => { m.visible.push(fn); },
                hasFocus: (n) => (ui.hasFocus ? ui.hasFocus(n) : true),
                open: (n) => ui.open(n), close: (n) => ui.close(n),
                comp: (n) => ui.comp(n), rhmi: ui.rhmi, timing: ui.timing,
                checked: (c, v) => (ui.checked ? ui.checked(c, v) : Promise.resolve()),
                selected: (c, v) => (ui.selected ? ui.selected(c, v) : Promise.resolve()),
                cells: (c, r, v) => (ui.cells ? ui.cells(c, r, v) : Promise.resolve()),
            },
            widget: opts.widgetFor === m.id ? ctx.widget : { loop() {}, set() {}, onChange() {}, active: () => false, onTap() {}, instances: () => [] },
            theme: () => (m.theme ? m.theme() : ctx.theme()),
            setTheme(fn) { m.theme = typeof fn === 'function' ? fn : null; if (isActive(m)) ctx.setTheme(m.theme || undefined); },
            canvas: (w, h) => ctx.canvas(w, h),
            loop(name, fps, fn) { m.loop = { name: name, fps: fps, fn: fn }; return { stop() {}, kick() { if (isActive(m) && kick) kick(); } }; },
            onTab: (fn) => { m.handlers.tab = fn; },
            onTap: (fn) => { m.handlers.tap = fn; },
            onTouch: (fn) => { m.handlers.touch = fn; },
            onBack: (fn) => { m.handlers.back = fn; },
            onScroll: (fn) => { m.handlers.scroll = fn; },
            onLayout: (fn) => ctx.onLayout(fn),
            onShutdown: (fn) => ctx.onShutdown(fn),
            sheet: (sh) => (isActive(m) ? ctx.sheet(sh) : false),
            hideButton: (id) => ctx.hideButton(id),
        };
        m.settings = settings;
        return sub;
    };

    // the page on screen: the open app's frame, with the hub's back pill drawn over it
    const BACK = { x: 725, y: 6, w: 150, h: 40 };     // top centre: free on every app's page (titles left, status right)
    let lastImage = 0;
    const hubImage = (name, cv) => {
        if (opts.drawBack) { try { opts.drawBack(cv, BACK, active); } catch (e) { /* the frame without it */ } }
        lastImage = Date.now();
        return ui.image(name, cv);
    };
    const inBack = (x, y) => x >= BACK.x - 12 && x <= BACK.x + BACK.w + 12 && y >= BACK.y - 12 && y <= BACK.y + BACK.h + 12;

    const setVisible = (m, v) => m.visible.forEach((fn) => { try { fn((m.loop && m.loop.name) || 'MAIN', v); } catch (e) { log.warn('[' + m.id + '] visible: ' + e.message); } });
    const open = (m) => {
        if (active === m) return;
        const was = active;
        active = m;
        if (was) setVisible(was, false);
        ctx.setTheme(m && m.theme ? m.theme : undefined);
        if (ctx.display) { ctx.display.lastWords = null; ctx.display.bgShown = null; }
        if (m) { setVisible(m, true); log.info('hub: ' + m.id + ' open'); } else log.info('hub: the tiles');
        if (kick) kick();
    };

    // the hub's own screen: its one loop draws the open app's frame or the tiles
    let kick = null;
    const lp = ctx.loop('MAIN', 30, async () => {
        if (active && active.loop) { await active.loop.fn(); return; }
        if (opts.drawHome) {
            const cv = ctx.canvas(opts.w || 1280, opts.h || 480);
            opts.drawHome(cv, mods, Date.now(), (m) => open(m));
            await ui.image('MAIN_GFX', cv);
        }
    });
    kick = lp && lp.kick;
    ui.onVisible((name, v) => {
        if (name !== 'MAIN') return;
        if (active) setVisible(active, v);
    });

    // touch, taps, tabs, back, scroll: the open app's, after the hub's own (the back pill, the tiles)
    ctx.onTouch((phase, x, y) => {
        if (active && phase === 1 && inBack(x, y)) { open(null); return true; }
        if (active && active.handlers.touch) return active.handlers.touch(phase, x, y);
        return false;
    });
    ctx.onTap((x, y) => {
        if (active) { if (inBack(x, y)) { open(null); return null; } return active.handlers.tap ? active.handlers.tap(x, y) : null; }
        if (opts.tileAt) { const m = opts.tileAt(mods, x, y); if (m) { open(m); return null; } }
        return null;
    });
    ctx.onTab((i) => (active && active.handlers.tab ? active.handlers.tab(i) : null));
    if (ctx.onBack) ctx.onBack(() => { if (active && active.handlers.back && active.handlers.back()) return true; if (active) { open(null); return true; } return false; });
    if (ctx.onScroll) ctx.onScroll((dy) => (active && active.handlers.scroll ? active.handlers.scroll(dy) : false));

    // the bar buttons the apps named: each click to the open app's handlers (Settings: the open app's own settings)
    const names = {};
    const wire = (b) => {
        if (names[b]) return;
        names[b] = true;
        ui.onClick(b, (ev) => {
            if (!active) return null;
            if (b === 'BTN_SETTINGS' && !(active.clicks[b] || []).length) return openSettings(active);
            return Promise.all((active.clicks[b] || []).map((fn) => Promise.resolve().then(() => fn(ev))));
        });
    };
    const openSettings = (m) => {
        const d = ctx.display;
        if (d.sheet && d.sheet.settings) { d.closeSheet(); return null; }
        const sh = listSheet(m.settings, m.title + ' settings', { version: ctx.spec.version });
        sh.settings = true;
        d.openSheet(sh);
        return null;
    };
    wire('BTN_SETTINGS');

    // the apps' settings from before the hub (the homelab sends hub_import.json once: the five apps' last saved
    // settings, prefixed): taken over before they start, once (Dec 6: the kit's settings.restore.json is skipped once
    // an app saved its own, and the hub had saved its defaults at its first start)
    try {
        const f = path.join(ctx.dataDir, 'hub_import.json');
        const old = JSON.parse(fs.readFileSync(f, 'utf8'));
        let n = 0;
        Object.keys(old || {}).forEach((k) => { if (k[0] !== '_' || k.indexOf('_reset_') === 0) { ctx.settings.values[k] = old[k]; n++; } });
        if (n) ctx.settings.set(Object.keys(old).find((k) => k[0] !== '_'), old[Object.keys(old).find((k) => k[0] !== '_')]);   // (saved once)
        fs.renameSync(f, path.join(ctx.dataDir, 'hub_import.done.json'));
        log.info('hub: took over ' + n + ' settings from the apps before the hub');
    } catch (e) { if (e.code !== 'ENOENT') log.warn('hub: settings import: ' + e.message); }

    // each app: its main.js, then its start() with its own context (one at a time, START_MS each at most)
    for (const m of mods) {
        // (just booted: the later apps wait for the boot to settle, a few seconds apart)
        if (LATE_APPS.indexOf(m.id) >= 0) {
            const up = uptimeS();
            if (up < BOOT_S) { log.info('hub: ' + m.id + ' waits ' + Math.round(BOOT_S - up) + ' s for the head unit to settle'); await new Promise((ok) => setTimeout(ok, (BOOT_S - up) * 1000)); }
            await new Promise((ok) => setTimeout(ok, LATE_GAP_MS));
        }
        try {
            loading = m.id;
            require(path.join(JS, m.id, 'main.js'));
        } catch (e) {
            m.error = 'load: ' + (e && e.message || e);
            log.error('hub: ' + m.id + ' did not load', e);
        } finally { loading = null; }
        const impl = registered[m.id];
        if (!impl || !impl.start) { if (!m.error) m.error = 'no app in its main.js'; continue; }
        const sub = subCtx(m);
        const t0 = Date.now();
        const run = Promise.resolve().then(() => impl.start(sub)).then(() => { m.started = true; log.info('hub: ' + m.id + ' started in ' + (Date.now() - t0) + ' ms'); },
            (e) => { m.error = 'start: ' + (e && e.message || e); log.error('hub: ' + m.id + ' start failed', e); });
        await Promise.race([run, new Promise((ok) => setTimeout(ok, START_MS))]);
        if (!m.started && !m.error) log.warn('hub: ' + m.id + ' still starting after ' + START_MS + ' ms, going on');
        Object.keys(m.clicks).forEach(wire);
    }
    // (clicks registered later, after a slow start)
    setInterval(() => mods.forEach((m) => Object.keys(m.clicks).forEach(wire)), 5000).unref();
    return { mods: mods, open: (id) => open(id ? byId[id] : null), active: () => active };
}

module.exports = { start, take, subSettings };
