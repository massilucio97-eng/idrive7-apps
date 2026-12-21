'use strict';
/**
 * Carburante (mas_carburante): the cheapest fuel stations around a chosen comune, from the official MIMIT
 * open data (Osservaprezzi carburanti, IODL 2.0): the prices in force at 8 in the morning, published daily.
 *
 * Screen MAIN (an HMI list): a status line, the ten cheapest stations (price, distance, brand; name and
 * address on the second row), "Aggiorna i prezzi", then the settings (fuel, self / servito, zone, radius).
 *
 * Where: the car's own GPS position is not read (no app in the community reads it yet): the distance is from
 * the centre of the chosen comune (the mean of its stations' coordinates), so no address is ever stored.
 *
 * Data: the two files are read line by line as they arrive (fuel_http.js), and only the stations within
 * 25 km of the zone and their prices are kept, in <data>/zone.json (a few hundred KB): changing fuel, service
 * or radius needs no download; changing the zone does. A new download at start and every 30 minutes when
 * the kept data is older than 6 hours, or with "Aggiorna i prezzi".
 *
 * Diary (fuellog.js): the tank level and the odometer (KombiIF.statusRangeTankStatus, read every 10 s) find each
 * refuel by themselves; the status line then asks where: a tap on the station in the list keeps its price, "Non ho
 * fatto benzina in questi" keeps the refuel without one. Screen DIARY: the real consumption, cost per km, the
 * month's spend and the last refuels. Kept in <data>/diario.json.
 *
 * Trend (trend.js): each day's prices of the zone's stations are kept 15 days (<data>/storico.json); the line under
 * the status says whether the stations around are raising or lowering their prices since the day before (the others
 * usually follow within 1-3 days), so whether to fill up today or wait. With the range under twice the range notice,
 * a notification once a day when the prices are rising.
 *
 * Welcome (welcome.js, meteo.js): when you get in (the app's start with the head unit, the car woken, the driver's
 * door opened; at most once every 15 min, never while driving) four large cards over the whole centre screen for 8 s:
 * the weather (Open-Meteo), the range with the real km/l, the prices around, the last trip. With prices rising or the
 * range low, Ambient config flashes the lights orange twice.
 *
 * Monthly report (report.js): the trips grouped by street of departure and of arrival (sent by the phone's Shortcuts),
 * the refuels and the totals, as a page (printable to PDF) and a CSV, sent to the phone as ntfy attachments on
 * <topic>-avvisi at the first start of a month for the month before, or with "Invia il riepilogo" on the diary.
 *
 * Modalità officina (workshop.js, officina.js): before leaving the car to a mechanic, our apps behind a PIN (IPTV too), the
 * trip recorded and sent to the phone; off with the PIN, from the phone, or by itself when the owner's iPhone comes back.
 *
 * Read only: nothing is written to the car. Node 8: no ?., ?? or object spread.
 */
const fs = require('fs');
const path = require('path');
const mgu = require('./kit/mgu');
const M = require('./mimit');
const fuelHttp = require('./fuel_http');
const LOG = require('./fuellog');
const PHONE = require('./phone');
const NOTIFY = require('./notify');
const TR = require('./trend');
const METEO = require('./meteo');
const REPORT = require('./report');
const APPLOG = require('./applog');
const WORKSHOP = require('./workshop');
const DASH = require('./dash');
const BURN = require('./burn');
const homewidget = require('./kit/homewidget');
const FS = require('./kit/fullscreen');
const G = require('./kit/gauges');
const fonts = require('./kit/fonts');
const pack = require('./kit/pack');
const { createWelcome } = require('./welcome');
const { RenderClient } = require('./kit/renderd');
const record = require('./kit/record');

const FILES = { stations: '/images/exportCSV/anagrafica_impianti_attivi.csv', prices: '/images/exportCSV/prezzo_alle_8.csv' };
const ROWS = 10;
const STALE_MS = 6 * 3600 * 1000, CHECK_MS = 30 * 60 * 1000, MOVE_KM = 8, RETRY_MS = 10 * 60 * 1000;
const FUEL_NAME = { benzina: 'Benzina', gasolio: 'Gasolio', gpl: 'GPL', metano: 'Metano' };
const MODE_NAME = { self: 'self', servito: 'servito', any: 'self o servito' };

const euro = (p) => p.toFixed(3).replace('.', ',') + ' €';
const kmText = (k) => (k < 10 ? k.toFixed(1).replace('.', ',') : String(Math.round(k))) + ' km';
const title = (s) => String(s || '').toLowerCase().replace(/(^|[\s'(-])(\S)/g, (m, a, b) => a + b.toUpperCase());
/** "2026-11-24" -> "24/11" */
const dayMonth = (d) => { const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(d || ''); return m ? m[3] + '/' + m[2] : '?'; };
/** "24/11/2026 07:15:00" -> "24/11" */
const reportDay = (at) => { const m = /^(\d{2})\/(\d{2})\//.exec(at || ''); return m ? m[1] + '/' + m[2] : ''; };
const num1 = (x) => x.toFixed(1).replace('.', ',');
const kmInt = (k) => String(Math.round(k)).replace(/\B(?=(\d{3})+(?!\d))/g, '.');
const dateText = (ms) => { const d = new Date(ms); return ('0' + d.getDate()).slice(-2) + '/' + ('0' + (d.getMonth() + 1)).slice(-2); };
const KOMBI = 'de.bmw.infotainment.KombiIF';
const CDS = 'de.bmw.infotainment.vehicle.CDS', CDS2 = 'de.bmw.infotainment.vehicle.CDS2';
const CONDITIONS = { PARKEN_BN_NIO: 1, PARKEN_BN_IO: 2, STANDFUNKTIONEN_KUNDE_NICHT_IM_FZG: 3, WOHNEN: 5,
    PRUEFEN_ANALYSE_DIAGNOSE: 7, FAHRBEREITSCHAFT_HERSTELLEN: 8, FAHREN: 10, FAHRBEREITSCHAFT_BEENDEN: 12 };
const conditionOf = (x) => { const n = typeof x === 'number' ? x : CONDITIONS[x]; return n >= 1 && n <= 12 ? n : undefined; };
const WELCOME_COOLDOWN_MS = 15 * 60 * 1000;
/** "13,0 km · 0,85 l · 1,48 €" (what is known of it) */
const tripText = (t) => num1(t.km) + ' km' + (t.litres !== null ? ' · ' + t.litres.toFixed(2).replace('.', ',') + ' l' : '') +
    (t.eur !== null ? ' · ' + t.eur.toFixed(2).replace('.', ',') + ' €' : t.litres === null ? ' · consumo non ancora noto' : ' · prezzo: indica un distributore al prossimo pieno');

mgu.run({
    async start(ctx) {
        const { ui, settings, log } = ctx;
        // 0.14.2: the last log lines in memory too: on the car the data folder was full (Nov 29 - Dec 18, error -122,
        // EDQUOT), the log file stopped there and the lines sent to the phone were three weeks old
        const memLog = [];
        ['info', 'warn', 'error'].forEach((lv) => {
            const f = log[lv].bind(log);
            log[lv] = (...a) => {
                try { memLog.push(new Date().toISOString() + ' ' + lv.toUpperCase() + ' ' + a.map((x) => (x && x.stack) || (typeof x === 'string' ? x : JSON.stringify(x))).join(' ')); if (memLog.length > 400) memLog.shift(); } catch (e) { /* never in the way */ }
                return f(...a);
            };
        });
        /* 0.14.2: the data folder full (EDQUOT -122, ENOSPC): what takes the room, and our own files that can go */
        const FULL = /-122|EDQUOT|ENOSPC|quota/i;
        function sizes() {
            const out = [], big = [], root = path.resolve(ctx.dataDir, '..');
            const walk = (d, depth) => {
                let n = 0;
                try {
                    fs.readdirSync(d).forEach((f) => {
                        const p = path.join(d, f);
                        try { const st = fs.lstatSync(p); if (st.isDirectory()) n += 4096 + (depth < 6 ? walk(p, depth + 1) : 0); else { const b = st.blocks != null ? st.blocks * 512 : st.size; n += b; big.push([path.relative(root, p), b]); } } catch (e) { /* gone */ }
                    });
                } catch (e) { /* not readable */ }
                return n;
            };
            try {
                fs.readdirSync(ctx.dataDir).forEach((f) => {
                    const p = path.join(ctx.dataDir, f);
                    try { const st = fs.lstatSync(p); out.push([f, st.isDirectory() ? walk(p, 0) : (st.blocks != null ? st.blocks * 512 : st.size)]); } catch (e) { /* gone */ }
                });
            } catch (e) { out.push(['(cartella dati non leggibile: ' + e.message + ')', 0]); }
            out.sort((a, b) => b[1] - a[1]);
            big.length = 0;
            const app = walk(root, 0);
            big.sort((a, b) => b[1] - a[1]);
            let df = '';
            try { const v = fs.statfsSync(ctx.dataDir); df = 'disco libero ' + Math.round(v.bavail * v.bsize / 1048576) + ' MB'; } catch (e) { df = 'statfs: ' + e.message; }
            try { const m = fs.readFileSync('/proc/mounts', 'utf8').split('\n').filter((l) => /\/var\/opt/.test(l)); df += '; mount: ' + m.join(' | '); } catch (e) { /* none */ }
            try { df += '; uid ' + process.getuid() + ' gid ' + process.getgid(); } catch (e) { /* none */ }
            return { files: out, data: out.reduce((a, x) => a + x[1], 0), app: app, big: big.slice(0, 15), df: df };
        }
        // 0.14.3: the caches gzipped (zone + storico were 325 KB of JSON, ~40 KB gzipped): the app's whole folder, code
        // included, has a small quota on the car and the data filled it
        const zlib = require('zlib');
        const readJ = (f) => {
            try { return JSON.parse(zlib.gunzipSync(fs.readFileSync(f + '.gz')).toString('utf8')); } catch (e) { /* not gzipped yet */ }
            return JSON.parse(fs.readFileSync(f, 'utf8'));
        };
        const writeJ = (f, obj) => {
            fs.writeFileSync(f + '.gz.tmp', zlib.gzipSync(JSON.stringify(obj), { level: 9 }));
            fs.renameSync(f + '.gz.tmp', f + '.gz');
            try { fs.unlinkSync(f); } catch (e) { /* none */ }
        };
        let freedAt = 0;
        function freeSpace(why) {
            if (Date.now() - freedAt < 60000) return false;
            freedAt = Date.now();
            let freed = 0;
            const drop = (f) => { try { const st = fs.statSync(f); fs.unlinkSync(f); freed += st.size; } catch (e) { /* none */ } };
            try {
                fs.readdirSync(ctx.dataDir).forEach((f) => {
                    if (/\.tmp$|\.log\.1$|^dyn_/.test(f)) drop(path.join(ctx.dataDir, f));
                    // the old plain JSON once its gzipped copy is there
                    if (/^(zone|storico)\.json$/.test(f) && fs.existsSync(path.join(ctx.dataDir, f + '.gz'))) drop(path.join(ctx.dataDir, f));
                });
                // the log itself: its last 64 KB kept
                const lf = path.join(ctx.dataDir, 'mas_carburante.log');
                const st = fs.statSync(lf);
                if (st.size > 65536) {
                    const fd = fs.openSync(lf, 'r'), buf = Buffer.alloc(65536);
                    fs.readSync(fd, buf, 0, 65536, st.size - 65536); fs.closeSync(fd);
                    fs.truncateSync(lf, 0);
                    freed += st.size;
                    try { fs.writeFileSync(lf, buf); freed -= 65536; } catch (e) { /* kept empty */ }
                }
            } catch (e) { /* what could go went */ }
            // still nothing freed when the diary must be written: the stations' cache goes (the next refresh makes it again)
            if (freed < 8192 && why !== 'start') { drop(path.join(ctx.dataDir, 'zone.json')); drop(path.join(ctx.dataDir, 'zone.json.gz')); }
            if (why === 'start' && freed === 0) return false;   // nothing to say at a normal start
            const z = sizes();
            log.warn('data folder full (' + why + '): ' + Math.round(freed / 1024) + ' KB freed; data ' + Math.round(z.data / 1024) + ' KB, app ' + Math.round(z.app / 1024) + ' KB; ' +
                z.files.slice(0, 8).map((x) => x[0] + ' ' + Math.round(x[1] / 1024) + ' KB').join(', ') + '; ' + z.df);
            return freed > 0;
        }
        // 0.14.3: the plain caches turned into gzipped ones; the plain file goes first, so the room is there to write
        const migrated = {};
        ['zone.json', 'storico.json'].forEach((f) => {
            const pf = path.join(ctx.dataDir, f);
            if (!fs.existsSync(pf) || fs.existsSync(pf + '.gz')) return;
            try { migrated[f] = JSON.parse(fs.readFileSync(pf, 'utf8')); } catch (e) { /* unreadable: it goes */ }
            try { fs.unlinkSync(pf); } catch (e) { /* stays */ }
            try { if (migrated[f]) writeJ(pf, migrated[f]); } catch (e) { log.warn(f + ' not gzipped: ' + e.message); }
        });
        freeSpace('start');
        // the drawn page's fonts: Inter (OFL, data/fonts, as IPTV), with the accents the Italian needs
        try {
            const src = pack.open(fs.existsSync(path.join(__dirname, 'fonts.pack')) || fs.existsSync(path.join(__dirname, 'fonts')) ? path.join(__dirname, 'fonts') : path.join(__dirname, 'data', 'fonts'));
            if (fonts.register('cl_bold', src.json('cl_bold.json')) && fonts.register('cl_med', src.json('cl_med.json'))) DASH.setFonts('cl_bold', 'cl_med');
        } catch (e) { log.warn('fonts: ' + e.message); }
        const http = fuelHttp.client(ctx.dataDir);
        const cacheFile = path.join(ctx.dataDir || '.', 'zone.json');
        let zone = null, busy = false, lastError = null, shown = [];
        const diaryFile = path.join(ctx.dataDir || '.', 'diario.json');
        let diary = LOG.empty(), carSignals = false, savedKm = null;
        try { diary = JSON.parse(fs.readFileSync(diaryFile, 'utf8')); if (!diary.refuels) diary = LOG.empty(); } catch (e) { diary = LOG.empty(); }
        const saveDiary = () => {
            const w = () => { fs.writeFileSync(diaryFile + '.tmp', JSON.stringify(diary)); fs.renameSync(diaryFile + '.tmp', diaryFile); };
            try { w(); diary.saveErr = null; }
            catch (e) {
                if (FULL.test(e.message) && freeSpace('diario')) { try { w(); return; } catch (e2) { e = e2; } }
                log.warn('diario.json not written: ' + e.message);
                // 0.14.2: once a day the phone is told (the diary is kept only in memory until it can be written)
                if (FULL.test(e.message) && Date.now() - (diary.fullToldAt || 0) > 24 * 3600000) {
                    try {   // notifier is made further down: before it (TDZ) this throws and the phone is told at the next save
                        notifier.alert('Carburante: memoria piena', 'La cartella dell\'app è piena: il diario non viene salvato. Manda "log" e lo sistemiamo.', ['warning'], 4);
                        diary.fullToldAt = Date.now();
                    } catch (e3) { /* later */ }
                }
            }
        };

        const histFile = path.join(ctx.dataDir || '.', 'storico.json');
        let hist = { days: {} }, trend = null;
        try { hist = migrated['storico.json'] || readJ(histFile); if (!hist || !hist.days) hist = { days: {} }; } catch (e) { hist = { days: {} }; }
        const saveHist = () => {
            try { writeJ(histFile, hist); }
            catch (e) { log.warn('storico.json not written: ' + e.message); }
        };
        try { zone = migrated['zone.json'] || readJ(cacheFile); log.info('zone.json: ' + zone.comune + ', ' + Object.keys(zone.stations || {}).length + ' stations'); }
        catch (e) { zone = null; }
        if (zone && zone.pricesDate && !hist.days[zone.pricesDate]) { hist = TR.record(hist, zone.pricesDate, zone); saveHist(); }

        const choice = () => ({
            fuel: M.FUELS[settings.get('fuel')] ? settings.get('fuel') : 'benzina',
            mode: ['self', 'servito', 'any'].indexOf(settings.get('mode')) >= 0 ? settings.get('mode') : 'self',
            radius: Number(settings.get('radius')) || 10,
            zone: String(settings.get('zone') || 'RIVOLI').toUpperCase(),
            max: ROWS,
        });
        // the iPhone's position (phone.js), when fresh; else the zone in the settings, as before
        // the welcome's name: "nome Massimo" sent to the car's channel (phone.js), kept in <data>/nome.json
        const nameFile = path.join(ctx.dataDir || '.', 'nome.json');
        let who = { name: '', at: 0 };
        try { const j = JSON.parse(fs.readFileSync(nameFile, 'utf8')); if (j && typeof j.name === 'string') who = j; } catch (e) { /* none yet */ }
        const onName = (n, at) => {
            if (at <= who.at) return;
            who = { name: n, at: at };
            try { fs.writeFileSync(nameFile, JSON.stringify(who)); } catch (e) { /* kept for this run */ }
            log.info('welcome name ' + (n ? 'set' : 'removed'));
        };
        // the "modalità officina" (workshop.js): its commands from the phone come with the position messages
        let workshop = null;
        const phone = PHONE.start(http, ctx.dataDir, log, () => true, onName, (cmd, at) => { if (workshop) workshop.command(cmd, at); },
            // "report" from the phone (Siri): a month's report again, the attachments of ntfy.sh lasting only 3 hours
            (y, m, at) => {
                if (at <= (diary.reportCmdAt || 0) || Date.now() - at > 10 * 60 * 1000) return;
                diary.reportCmdAt = at; saveDiary();
                log.info('report ' + y + '-' + (m + 1) + ' asked from the phone');
                sendReport(y, m, 'phone');
            },
            // "salvato 2026-11": the phone's script (extras/report_salva.js) has the month's report in Files
            (key) => { if (diary.reportSaved !== key) { diary.reportSaved = key; saveDiary(); log.info('report ' + key + ': saved on the phone'); } },
            // "log" from the phone: the app's log to the phone, also when its page cannot be reached
            (at) => {
                if (at <= (diary.logCmdAt || 0) || Date.now() - at > 10 * 60 * 1000) return;
                diary.logCmdAt = at; saveDiary();
                log.info('log asked from the phone');
                sendLogs();
            },
            // 0.13.0: "pieno 50" from the phone: what the last refuel cost; the litres follow from the price
            (eur, at, price) => {
                if (at <= (diary.paidCmdAt || 0) || Date.now() - at > 3 * 24 * 3600 * 1000) return;
                diary.paidCmdAt = at;
                const r = LOG.setPaid(diary, eur, price);
                saveDiary();
                if (!r) { notifier.alert('Rifornimento', 'Non trovo un rifornimento a cui assegnare ' + eur.toFixed(2).replace('.', ',') + ' €.', ['fuelpump'], 3); return; }
                log.info('refuel at ' + r.km + ' km: paid ' + eur);
                notifier.alert('Rifornimento corretto', eur.toFixed(2).replace('.', ',') + ' €' + (r.price ? ' = ' + num1(r.litres) + ' l a ' + r.price.toFixed(3).replace('.', ',') + ' €/l' : ': i litri li calcolo quando scegli il distributore') + ' (l\'indicatore ne aveva visti ' + num1(r.gauge) + ').', ['fuelpump'], 3);
                renderDiary(); render();
            });
        const pos = () => (settings.get('gps') !== false ? phone.position() : null);
        const near = (z, p) => z && z.gps && z.centre && M.km(z.centre.lat, z.centre.lon, p.lat, p.lon) < MOVE_KM;
        const fresh = () => {
            const c = choice(), p = pos();
            if (!zone || Date.now() - (zone.fetchedAt || 0) >= STALE_MS) return false;
            return p ? near(zone, p) : !zone.gps && zone.comune === c.zone;
        };
        /** What to show: { zone, from, label } (from: the phone's position, distances from it) or null. */
        const shown_ = () => {
            const c = choice(), p = pos();
            if (zone && p && near(zone, p)) return { zone: zone, from: p, label: 'da te (iPhone)' };
            if (zone && !zone.gps && zone.comune === c.zone) return { zone: zone, from: null, label: 'da ' + title(c.zone) };
            return null;
        };
        let lastTry = 0;
        // to the phone: notifications (ntfy app) and the summary for the Home screen widget
        // 0.14.6: the channel for our other apps on this car (Gestione app's Esporta): their folders can't read ours
        try { fs.writeFileSync('/tmp/mas_ponte.json', JSON.stringify({ topic: phone.topic }), { mode: 0o644 }); fs.chmodSync('/tmp/mas_ponte.json', 0o644); } catch (e) { log.warn('/tmp/mas_ponte.json: ' + e.message); }
        const notifier = NOTIFY.start(http, phone.topic, log, () => settings.get('notify') !== false);
        let lastRange = null, kmChangedAt = Date.now(), kmSeen = null;

        /* ---------- the welcome ---------- */
        const meteo = METEO.start(http, ctx.dataDir, log);
        const meteoRefresh = () => {
            const p = pos();
            if (p) meteo.refresh(p, '');
            else if (zone && zone.centre) meteo.refresh(zone.centre, zone.gps ? '' : title(zone.comune));
        };
        setTimeout(meteoRefresh, 8000);
        setInterval(meteoRefresh, 10 * 60 * 1000);
        const welcome = createWelcome({ log, RenderClient, Recorder: record.Recorder });
        const welcomeFile = path.join(ctx.dataDir || '.', 'benvenuto.json');
        let lastWelcome = 0, condition = null, speed = null, driverDoor = null;
        try { lastWelcome = Number(JSON.parse(fs.readFileSync(welcomeFile, 'utf8')).at) || 0; } catch (e) { lastWelcome = 0; }
        function welcomeCards() {
            const c = choice(), sm = LOG.summary(diary, Date.now()), lc = diary.lastClosed;
            const range = lastRange !== null ? lastRange : typeof diary.lastRange === 'number' ? diary.lastRange : null;
            const thr = Number(settings.get('rangeAlert')) || 0, low = range !== null && thr > 0 && range < thr;
            const w = meteo.card() || { icon: 'cloud', lab: 'Meteo', val: '—', sub: http.online() ? 'in arrivo' : 'serve internet' };
            const kml = sm.l100 ? 100 / sm.l100 : null;
            const r = { icon: 'pump', lab: 'Autonomia', val: range !== null ? range + ' km' : '—', sub: kml ? num1(kml) + ' km/l reali' : 'consumo dopo 2 pieni',
                accent: low ? '#F0997B' : undefined };
            const b = shown[0], lab = FUEL_NAME[c.fuel] + ' in zona';
            let f;
            if (trend && trend.kind === 'up') f = { icon: 'up', lab: lab, val: 'In salita', sub: 'fai il pieno oggi', accent: '#F0997B' };
            else if (trend && trend.kind === 'down') f = { icon: 'down', lab: lab, val: 'In calo', sub: 'puoi aspettare', accent: '#5DCAA5' };
            else if (b) f = { icon: trend ? 'flat' : 'pump', lab: lab, val: euro(b.price), sub: (trend ? 'stabili · ' : '') + (b.brand || 'Pompa bianca') + ' ' + kmText(b.km) };
            else f = { icon: 'pump', lab: lab, val: '—', sub: 'prezzi in arrivo' };
            let t;
            if (lc) {
                const mins = lc.start && lc.end ? Math.max(1, Math.round((lc.end - lc.start) / 60000)) : null;
                t = lc.eur !== null && lc.eur !== undefined
                    ? { icon: 'route', lab: 'Ultimo viaggio', val: lc.eur.toFixed(2).replace('.', ',') + ' €', sub: num1(lc.km) + ' km' + (mins ? ' · ' + mins + ' min' : '') }
                    : { icon: 'route', lab: 'Ultimo viaggio', val: num1(lc.km) + ' km', sub: (mins ? mins + ' min · ' : '') + 'costo al prossimo pieno' };
            } else t = { icon: 'route', lab: 'Ultimo viaggio', val: '—', sub: 'nessun viaggio ancora' };
            return { cards: [w, r, f, t], alert: !!(trend && trend.kind === 'up') || low };
        }
        function maybeWelcome(why) {
            if (settings.get('welcome') === false || welcome.busy()) return;
            if (workshop && workshop.on()) return;                                  // someone else is driving
            if (condition === 10 || (speed !== null && speed > 3)) return;          // driving: never
            if (Date.now() - lastWelcome < WELCOME_COOLDOWN_MS) return;
            lastWelcome = Date.now();
            try { fs.writeFileSync(welcomeFile, JSON.stringify({ at: lastWelcome })); } catch (e) { /* kept for this run */ }
            const w = welcomeCards();
            log.info('welcome (' + why + '): ' + JSON.stringify(w.cards.map((x) => x.val)) + (w.alert ? ', flash' : ''));
            welcome.show(w.cards, { alert: w.alert && settings.get('welcomeFlash') !== false, name: who.name });
        }
        // the car's state, the driver's door, the speed: when to welcome, and never while driving
        ctx.signals.watch('de.bmw.infrastructure.VehicleCondition', '1', {
            VehicleCondition: (v) => {
                const n = conditionOf(v && v.statusConditionVehicle);
                if (n === undefined) return;
                const was = condition; condition = n;
                if (was !== null && was <= 3 && n >= 5 && n !== 10) maybeWelcome('the car woke up');
            },
        }, log).catch((e) => log.warn('vehicle state: ' + (e && e.message || e)));
        ctx.signals.watch('de.bmw.body.DoorsWindowsRoofMirrors', '1', {
            CentralLockingSystemAndPanelStatus: (v) => {
                const x = v && v.statusDoorSwitchDRD, open = x === 1 || /_OFFEN$/.test(String(x));
                if (driverDoor === false && open) maybeWelcome('driver door opened');
                if (x !== undefined && x !== null) driverDoor = open;
            },
        }, log).catch((e) => log.warn('doors: ' + (e && e.message || e)));
        ctx.signals.watch('de.bmw.infotainment.vehicle.Vehicle2', '1', {
            statusCarSpeed2: (v) => { const k = v && v.speedVehicleCentreOfGravity; if (typeof k === 'number' && k !== 65535) speed = k * 0.015625; },
        }, log).catch((e) => log.warn('speed: ' + (e && e.message || e)));
        /* ---------- the modalità officina: the trip of whoever has the car, our apps behind a PIN ---------- */
        workshop = WORKSHOP.create({ dataDir: ctx.dataDir, log, http, topic: phone.topic, notifier, phone, settings,
            car: { km: () => kmSeen, level: () => lastLevel, speed: () => speed }, changed: () => { render(); renderWorkshop(); } });
        // the PIN typed on the screen OFFICINA: mode 'exit' (the mode on), 'new1' / 'new2' (a new PIN, twice)
        const entry = { mode: null, digits: '', first: '', msg: '' };
        function renderWorkshop() {
            const on = workshop.on(), wst = workshop.state();
            if (!on && entry.mode === 'exit') { entry.mode = null; entry.digits = ''; }
            ui.text('OF_STATE', 'Modalità officina: ' + workshop.line());
            ui.text('OF_INFO', on ? 'Il diario, i viaggi e il canale del telefono sono nascosti; IPTV mostra solo il PIN. Per i contatti e il navigatore BMW usa il profilo Ospite.'
                : 'Quando lasci l\'auto a un meccanico o a un parcheggiatore: nasconde i tuoi dati nelle nostre app e registra il giro. ' +
                  (wst.pin ? 'PIN impostato.' : 'Imposta prima un PIN di 4 cifre.'));
            const waiting = entry.mode !== null;
            const dots = '●●●●'.slice(0, entry.digits.length) + '○○○○'.slice(entry.digits.length);
            const what = entry.mode === 'exit' ? 'PIN per uscire' : entry.mode === 'new1' ? 'Nuovo PIN' : entry.mode === 'new2' ? 'Ripeti il nuovo PIN' : '';
            ui.text('OF_PIN', waiting ? what + ':  ' + dots.split('').join(' ') + (entry.msg ? '   ·   ' + entry.msg : '') : entry.msg);
            ui.visible('OF_PIN', waiting || !!entry.msg);
            for (let d = 0; d <= 9; d++) ui.visible('OF_D' + d, waiting);
            ui.visible('OF_DEL', waiting);
            ui.visible('OF_ON', !on && !waiting);
            ui.visible('OF_EXIT', on && !waiting && !!wst.pin);
            ui.visible('OF_SETPIN', !on && !waiting);
            ui.text('OF_SETPIN', wst.pin ? 'Cambia il PIN' : 'Imposta il PIN');
            ui.visible('OF_HELP', !on);
        }
        function digit(d) {
            if (entry.mode === null || entry.digits.length >= 4) return;
            entry.digits += d; entry.msg = '';
            if (entry.digits.length < 4) { renderWorkshop(); return; }
            const pin = entry.digits;
            entry.digits = '';
            if (entry.mode === 'exit') {
                const r = workshop.tryPin(pin);
                if (r.ok) { entry.mode = null; entry.msg = 'PIN corretto: modalità disattivata, resoconto inviato al telefono'; }
                else if (r.wait) { entry.mode = null; entry.msg = 'Troppi tentativi: riprova tra ' + Math.ceil(r.wait / 60000) + ' min'; }
                else entry.msg = 'PIN errato, ancora ' + r.left + (r.left === 1 ? ' tentativo' : ' tentativi');
            } else if (entry.mode === 'new1') { entry.first = pin; entry.mode = 'new2'; }
            else if (entry.mode === 'new2') {
                if (pin === entry.first && workshop.setPin(pin)) { entry.mode = null; entry.msg = 'PIN salvato (in auto c\'è solo una sua versione cifrata)'; log.info('officina: PIN set'); }
                else { entry.mode = 'new1'; entry.msg = 'I due PIN non coincidono: ricomincia'; }
                entry.first = '';
            }
            render(); renderWorkshop();
        }
        for (let d = 0; d <= 9; d++) { const k = String(d); ui.onClick('OF_D' + k, () => digit(k)); }
        ui.onClick('OF_DEL', () => { if (entry.digits) entry.digits = entry.digits.slice(0, -1); else { entry.mode = null; entry.msg = ''; } renderWorkshop(); });
        ui.onClick('OF_ON', () => { entry.msg = ''; workshop.activate('dallo schermo'); renderWorkshop(); });
        ui.onClick('OF_EXIT', () => {
            const w = workshop.state();
            if (Date.now() < (w.lockUntil || 0)) { entry.msg = 'Troppi tentativi: riprova tra ' + Math.ceil((w.lockUntil - Date.now()) / 60000) + ' min'; renderWorkshop(); return; }
            entry.mode = 'exit'; entry.digits = ''; entry.msg = ''; renderWorkshop();
        });
        ui.onClick('OF_SETPIN', () => { entry.mode = 'new1'; entry.digits = ''; entry.first = ''; entry.msg = ''; renderWorkshop(); });
        ui.onClick('BTN_OFFICINA', () => { entry.msg = ''; renderWorkshop(); ui.open('OFFICINA'); });
        setInterval(() => { if (ui.isVisible('OFFICINA')) renderWorkshop(); }, 5000);
        ui.text('OF_HELP', 'Come funziona: attivala prima di consegnare l\'auto. Mentre è attiva l\'app registra km, velocità massima, minuti sopra la velocità scelta ' +
            'nelle impostazioni e carburante usato (senza percorso: il GPS dell\'auto non viene letto).\n' +
            'Si disattiva da sola quando il tuo iPhone si ricollega all\'auto (CarPlay), dopo che se n\'era andato: serve il Comando rapido "CarPlay si connette" ' +
            'già usato per la posizione. Se la attivi con il telefono collegato resta attiva finché il telefono non si scollega e torna. Oppure: il PIN qui o in IPTV.\n' +
            'Dal telefono (anche con Siri): un Comando rapido con "Ottieni contenuto dell\'URL" https://ntfy.sh/' + phone.topic + ', metodo POST, corpo "officina on" ' +
            'per attivarla, "officina off" per disattivarla. Funziona quando l\'auto è accesa e ha internet.\n' +
            '3 PIN errati: il tastierino si ferma 5 minuti e ricevi un avviso. Il resoconto arriva sul telefono (app ntfy, canale -avvisi) appena l\'auto ha internet.');

        // the app starts with the head unit, which wakes when the car is opened: the welcome once the rest has come in
        setTimeout(() => maybeWelcome('start'), 6000);

        /* ---------- the real cost of a full tank: the price plus the road to get there ---------- */
        // the litres to fill (tank minus what is in it, from the car), the real consumption (else 6,5 l/100 km), the road
        // there and back (straight line x 1,35): each station's full tank including the trip; sorted by it (setting sort)
        let lastLevel = null;
        const eur2 = (x) => x.toFixed(2).replace('.', ',') + ' €';
        const ROAD = 1.35;
        function fullCost(list) {
            const tank = Number(settings.get('tank')) || 42, sm = LOG.summary(diary, Date.now());
            const l100 = sm.l100 || 6.5, litres = lastLevel !== null ? Math.max(5, tank - lastLevel) : tank * 0.75;
            list.forEach((x) => {
                x.trip = 2 * x.km * ROAD * l100 / 100 * x.price;
                x.full = litres * x.price + x.trip;
                x.litres = litres;
            });
            if (settings.get('sort') !== 'price') list.sort((a, b) => (a.full - b.full) || (a.km - b.km));
            return list;
        }

        /* ---------- the screen ---------- */
        /* ---------- the main page, drawn (fuel/dash.js, 0.12.0) ---------- */
        const view = { sel: 0, page: 0, days: 14, status: null, statusUntil: 0, vm: null, drawErr: false };
        // render() never throws (it runs from timers too: a throw there would stop the app); the error is kept for the page
        function render(status) {
            try { renderNow(status); view.err = null; }
            catch (e) { view.vm = null; view.err = e; if (!view.renderLogged) { view.renderLogged = true; log.error('render', e); } }
        }
        function renderNow(status) {
            const c = choice();
            const sz = shown_(), p = pos();
            const where = sz ? sz.label : p ? 'da te' : 'da ' + title(c.zone);
            let list = [], empty = '';
            if (sz && sz.zone.centre) {
                list = M.cheapest(sz.zone, Object.assign({}, c, { from: sz.from, max: 60 }));
                list = fullCost(list).slice(0, ROWS);
                if (!list.length) empty = 'Nessun distributore entro ' + c.radius + ' km ' + where + '.';
            } else if (sz && !sz.zone.centre) {
                empty = 'Nessun distributore registrato nel comune di ' + title(c.zone) + '.';
            } else {
                empty = busy ? 'Scarico i prezzi dei distributori...' : lastError ? 'Prezzi non disponibili: ' + lastError + '.' : 'Nessun dato: tocca Aggiorna.';
            }
            if (shown.length && list.length && (!shown[view.sel] || !list[view.sel] || shown[view.sel].id !== list[view.sel].id)) {
                const keep = shown[view.sel] && list.findIndex((x) => x.id === shown[view.sel].id);
                view.sel = keep >= 0 ? keep : 0;
            }
            if (view.sel >= list.length) view.sel = 0;
            shown = list;
            trend = sz && sz.zone.centre ? TR.compute(hist, sz.zone, Object.assign({}, c, { from: sz.from })) : null;
            maybeTrendAlert();
            publishState(list);
            const wOn = !!(workshop && workshop.on());
            if (wOn && (ui.isVisible('DIARY') || ui.isVisible('PHONE'))) ui.open('MAIN');
            if (status) { view.status = status; view.statusUntil = Date.now() + 7000; }
            else if (lastError && !list.length) { view.status = null; }
            const pend = LOG.pending(diary), sm = LOG.summary(diary, Date.now()), lt = diary.lastClosed;
            const tank = Number(settings.get('tank')) || 42, range = lastRange !== null ? lastRange : typeof diary.lastRange === 'number' ? diary.lastRange : null;
            const thr = Number(settings.get('rangeAlert')) || 0, kml = sm.l100 ? 100 / sm.l100 : null;
            const mesi = ['gennaio', 'febbraio', 'marzo', 'aprile', 'maggio', 'giugno', 'luglio', 'agosto', 'settembre', 'ottobre', 'novembre', 'dicembre'];
            const series = sz && sz.zone.centre ? TR.series(hist, sz.zone, Object.assign({}, c, { from: sz.from }), view.days) : [];
            const w = meteo.card();
            view.vm = {
                range, rangeLow: range !== null && thr > 0 && range < thr,
                tankPct: lastLevel !== null ? lastLevel / tank : null,
                tankLine: (lastLevel !== null ? num1(lastLevel) + ' l su ' + tank : 'serbatoio ' + tank + ' l') + (kml ? ' · ' + num1(kml) + ' km/l reali' : ' · km/l dopo 2 pieni'),
                workshop: wOn,
                monthLabel: mesi[new Date().getMonth()], monthEur: sm.month.eur.toFixed(2).replace('.', ',') + ' €',
                eurKm: sm.eurKm !== null ? sm.eurKm.toFixed(3).replace('.', ',') : null,
                trip1: lt ? (() => {
                    // the streets come with the phone's CarPlay messages (report.js placeTrips puts them on the diary's trips)
                    const tr = (diary.trips || []).filter((t) => t.start === lt.start)[0] || lt, pn = (q) => q ? title(q.via || q.comune || '') : '';
                    return tr.from && tr.to && pn(tr.from) && pn(tr.to) ? pn(tr.from) + ' – ' + pn(tr.to) : 'Il ' + dateText(lt.start);
                })() : 'Nessun viaggio ancora',
                trip2: lt ? tripText(lt) : 'Il diario si riempie da solo guidando',
                head: FUEL_NAME[c.fuel] + ' ' + MODE_NAME[c.mode] + ' · costo reale del pieno',
                when: zone && zone.pricesDate ? 'prezzi del ' + dayMonth(zone.pricesDate) : '',
                pending: pend && !wOn ? 'Rifornimento trovato: +' + num1(pend.litres) + ' l. Tocca dove hai fatto benzina' : null,
                stations: list.map((x) => ({
                    id: x.id, brand: x.brand || 'Pompa bianca',
                    title: (x.brand || 'Pompa bianca') + ' · ' + title(x.addr),
                    sub: kmText(x.km) + (typeof x.full === 'number' ? ' · pieno ' + eur2(x.full) : '') +
                        (list[0] && x !== list[0] && typeof x.full === 'number' && typeof list[0].full === 'number' ? ' (+' + eur2(Math.max(0, x.full - list[0].full)).replace(' €', '') + ')' : '') +
                        ' · ' + title(x.comune),
                    price: x.price.toFixed(3).replace('.', ','), mode: x.self ? 'self' : 'servito',
                })),
                bestTag: settings.get('sort') !== 'price', empty,
                sel: view.sel, page: view.page,
                goLabel: list.length ? 'Portami lì · ' + ((list[view.sel] && list[view.sel].brand) || 'Pompa bianca') : 'Portami lì',
                status: null,
                days: view.days, series, trend,
                advice: trend ? (trend.kind === 'up' ? 'In salita: fai il pieno oggi' : trend.kind === 'down' ? 'In calo: se puoi, aspetta' : 'Prezzi stabili in zona')
                    : Object.keys(hist.days).length < 2 ? 'Da domani ti dico se salgono o scendono' : 'Pochi distributori da confrontare',
                meteo: w ? w.val + ' · ' + w.sub : http.online() ? 'in arrivo' : 'serve internet',
                nav: wOn ? [{ key: 'officina', label: 'Officina', on: true }, { key: 'refresh', label: 'Aggiorna' }]
                    : [{ key: 'diary', label: 'Diario' }, { key: 'phone', label: 'Telefono' }, { key: 'officina', label: 'Officina' }, { key: 'refresh', label: 'Aggiorna' },
                        { key: 'stats', label: 'Statistiche' }, { key: 'settings', label: 'Impostazioni' }],
            };
        }
        // the page's taps and the controller's presses (the kit's focus ring runs over the same targets)
        function act(what, arg) {
            const vm = view.vm;
            if (what === 'select') {
                const s = shown[arg];
                if (!s) return;
                if (LOG.pending(diary) && !(workshop && workshop.on())) {
                    LOG.setStation(diary, s.price, (s.brand || 'Pompa bianca') + ', ' + title(s.addr) + ', ' + title(s.comune));
                    saveDiary(); log.info('refuel: station ' + s.id + ' at ' + s.price);
                    render('Rifornimento salvato: ' + (s.brand || 'Pompa bianca') + ' ' + euro(s.price));
                    return;
                }
                if (view.sel === arg) { takeMeThere(s); return; }       // a second tap on the selected one: go
                view.sel = arg; render();
            } else if (what === 'go') { if (shown[view.sel]) takeMeThere(shown[view.sel]); }
            else if (what === 'more') { view.page = (view.page + 1) % Math.max(1, arg); render(); }
            else if (what === 'days') { view.days = arg; render(); }
            else if (what === 'skip') { if (LOG.skip(diary)) { saveDiary(); render('Rifornimento ignorato'); } }
            else if (what === 'nav') {
                if (arg === 'diary') { renderDiary(); ui.open('DIARY'); }
                else if (arg === 'phone') openPhone();
                else if (arg === 'officina') { entry.msg = ''; renderWorkshop(); ui.open('OFFICINA'); }
                else if (arg === 'refresh') refresh('button');
                else if (arg === 'stats') { renderStats(); ui.open('STATS'); }
                // 0.14.5: the drawn page had no way to the settings (the HMI's button bar is under it)
                else if (arg === 'settings') { try { if (ui.openSettings) ui.openSettings(); else ui.open('SETTINGS'); } catch (e) { log.error('settings', e); } }
            }
            void vm;
        }
        const btn = (cv, key, x, y, w, h, fn, r) => FS.button(cv, key, x, y, w, h, () => { try { fn(); } catch (e) { log.error('tap ' + key, e); } }, { r: r != null ? r : 12, slop: 4 });
        FS.setup(ctx);
        // the frame is drawn into cv and then handed to the screen (ui.image): without it the page stays black
        ctx.loop('MAIN', 5, async () => {
            const cv = ctx.canvas(1600, 520), A = FS.area(cv);
            drawMain(cv, A);
            try { await ui.image('MAIN_GFX', cv); } catch (e) { if (!view.imgErr) { view.imgErr = true; log.error('present', e); } }
        });
        function drawMain(cv, A) {
            if (cv.chrome) G.frame(cv, ctx.theme(), ['Carburante'], 0, []);
            let err = null;
            if (!view.vm) render();
            err = view.err;
            if (err || !view.vm) {
                // never a black page: what went wrong, on the page and once in the log
                if (err && !view.drawErr) { view.drawErr = true; log.error('render', err); }
                cv.fillRect(0, 0, cv.w, cv.h, '#0b0d12');
                cv.text('Carburante: errore nel preparare la pagina', A.x + 20, A.y + 60, 26, '#F0997B', { font: 'bold', literal: true });
                cv.text(String(err && (err.stack || err.message) || 'nessun dato').split('\n').slice(0, 3).join('  |  ').slice(0, 160), A.x + 20, A.y + 100, 18, '#e8eaf0', { font: 'label', literal: true });
                cv.text('Dal telefono manda "log" al canale dell\'auto per ricevere il log completo.', A.x + 20, A.y + 140, 18, '#8a92a6', { font: 'label', literal: true });
                return;
            }
            const vm = Object.assign({}, view.vm, { status: Date.now() < view.statusUntil ? view.status : null, sel: view.sel, page: view.page });
            try { DASH.draw(cv, A, vm, { btn, act }); }
            catch (e) {
                // never a black page: the error on it, and once in the log
                if (!view.drawErr) { view.drawErr = true; log.error('draw', e); }
                cv.fillRect(0, 0, cv.w, cv.h, '#0b0d12');
                cv.text('Errore nel disegno della pagina: ' + (e && e.message || e), A.x + 20, A.y + 60, 24, '#F0997B', { font: 'label', literal: true });
            }
        }

        /* ---------- the download ---------- */
        async function refresh(why) {
            if (busy) return;
            if (!http.online()) { lastError = 'auto offline (serve l\'hotspot)'; render(); return; }
            busy = true; lastError = null; lastTry = Date.now();
            const c = choice(), p = pos();
            const t0 = Date.now();
            log.info('refresh (' + why + '): ' + (p ? 'around the phone' : c.zone));
            try {
                render('scarico i distributori...');
                const zr = M.zoneReader(p ? { lat: p.lat, lon: p.lon } : c.zone);
                const nb1 = await http.lines(FILES.stations, (l) => zr.line(l));
                const z = zr.done();
                log.info('stations: ' + z.total + ' read (' + Math.round(nb1 / 1024) + ' KB), ' + Object.keys(z.stations).length + ' kept, centre ' +
                    (z.centre ? z.centre.n + ' stations of ' + c.zone : 'none'));
                let pr = { date: null, prices: {} };
                if (z.centre) {
                    render('scarico i prezzi...');
                    const rd = M.priceReader(z.stations);
                    const nb2 = await http.lines(FILES.prices, (l) => rd.line(l));
                    pr = rd.done();
                    log.info('prices: ' + Object.keys(pr.prices).length + ' stations with prices (' + Math.round(nb2 / 1024) + ' KB)');
                }
                zone = { comune: p ? 'GPS' : c.zone, gps: !!p, fetchedAt: Date.now(), stationsDate: z.date, pricesDate: pr.date, centre: z.centre, stations: z.stations, prices: pr.prices };
                if (pr.date) { hist = TR.record(hist, pr.date, zone); saveHist(); log.info('storico: ' + Object.keys(hist.days).join(', ')); }
                try { writeJ(cacheFile, zone); }
                catch (e) { log.warn('zone.json not written: ' + e.message); }
                log.info('refresh done in ' + Math.round((Date.now() - t0) / 1000) + ' s');
            } catch (e) {
                lastError = e.message || String(e);
                log.warn('refresh failed: ' + lastError);
            }
            busy = false;
            render();
        }

        /** Prices rising and the range under twice the range notice's: one notification a day (diary.trendAlerted: the day). */
        function maybeTrendAlert() {
            if (!trend || trend.kind !== 'up' || settings.get('trendAlert') === false || !zone || !zone.pricesDate) return;
            const thr = Number(settings.get('rangeAlert')) || 80;
            if (lastRange === null || lastRange >= 2 * thr || diary.trendAlerted === zone.pricesDate) return;
            diary.trendAlerted = zone.pricesDate; saveDiary();
            const b = shown[0];
            notifier.alert('Prezzi in salita', trend.short + ' Autonomia ' + lastRange + ' km.' + (b ? ' Il più economico: ' + euro(b.price) + ' · ' + (b.brand || 'Pompa bianca') + ', ' + title(b.addr) + '.' : ''), ['chart_with_upwards_trend', 'fuelpump'], 3);
        }

        /** 0.14.8: what the trips cost, for the iPhone's spending widget (carburante_spese.js): the totals with the same
         *  stretch before, the last 14 days, 8 weeks (from Monday) and 6 months. Euro, 2 decimals. */
        function spendSummary() {
            try {
                const now = Date.now(), st = LOG.stats(diary, now), d = new Date(now), y = d.getFullYear(), m = d.getMonth(), dd = d.getDate();
                const at = (yy, mm, day) => new Date(yy, mm, day).getTime(), wd = (d.getDay() + 6) % 7;
                const days = [], weeks = [], months = [];
                for (let i = 13; i >= 0; i--) { const t = at(y, m, dd - i), x = (diary.days || {})[LOG.dayKey(t)]; days.push([LOG.dayKey(t), x ? Math.round(x.eur * 100) / 100 : 0]); }
                for (let i = 7; i >= 0; i--) { const a0 = at(y, m, dd - wd - 7 * i), r = LOG.sumDays(diary, a0, Math.min(now, a0 + 6 * 86400000)); weeks.push([LOG.dayKey(a0), r.eur]); }
                for (let i = 5; i >= 0; i--) { const a0 = at(y, m - i, 1), r = LOG.sumDays(diary, a0, Math.min(now, at(y, m - i + 1, 0))); months.push([LOG.dayKey(a0).slice(0, 7), r.eur]); }
                const P = (r) => ({ eur: r.eur, km: r.km, prev: r.prev ? r.prev.eur : null });
                return { today: P(st.today), week: P(st.week), month: P(st.month), year: P(st.year), avgDay: st.avgDay, days: days, weeks: weeks, months: months };
            } catch (e) { log.warn('spend summary: ' + e.message); return null; }
        }

        /** The summary for the widget (notify.js sends it only when it changed). */
        function publishState(list) {
            const sm = LOG.summary(diary, Date.now()), tm = LOG.tripsMonth(diary, Date.now()), lt = diary.lastClosed, b = list && list[0], c = choice();
            notifier.state({ data: {
                fuel: FUEL_NAME[c.fuel] + ' ' + MODE_NAME[c.mode], l100: sm.l100, eurKm: sm.eurKm, avgPrice: sm.avgPrice,
                month: { litres: sm.month.litres, eur: sm.month.eur, trips: tm.count, km: tm.km, tripsEur: tm.eur },
                lastTrip: lt ? { at: lt.start, km: lt.km, litres: lt.litres, eur: lt.eur } : null,
                best: b ? { price: b.price, brand: b.brand || 'Pompa bianca', addr: title(b.addr), comune: title(b.comune), km: b.km } : null,
                trend: trend ? { kind: trend.kind, text: trend.short } : null,
                // the widget's chart: the median price around, day by day (14 days)
                series: (() => { const sz = shown_(); return sz && sz.zone.centre ? TR.series(hist, sz.zone, Object.assign({}, c, { from: sz.from }), 14) : []; })(),
                kml: sm.l100 ? Math.round(1000 / sm.l100) / 10 : null,
                range: lastRange, odometer: diary.last ? diary.last.km : null, level: diary.last ? diary.last.level : null,
                spend: spendSummary(),
            } });
        }

        /* ---------- the diary ---------- */
        function renderDiary() {
            const sm = LOG.summary(diary, Date.now());
            ui.text('DIARY_1', sm.l100 !== null ? 'Consumo reale medio ' + num1(sm.l100) + ' l/100 km' + (sm.lastL100 !== null ? ' · ultimo pieno ' + num1(sm.lastL100) : '') :
                'Consumo reale: serve almeno un tratto di ' + LOG.MIN_KM + ' km tra due rifornimenti');
            ui.text('DIARY_2', (sm.eurKm !== null ? 'Costo ' + sm.eurKm.toFixed(3).replace('.', ',') + ' €/km' : 'Costo al km: serve il prezzo di due rifornimenti') +
                (sm.avgPrice !== null ? ' · prezzo medio ' + sm.avgPrice.toFixed(3).replace('.', ',') + ' €/l' : ''));
            ui.text('DIARY_3', 'Questo mese ' + num1(sm.month.litres) + ' l, ' + sm.month.eur.toFixed(2).replace('.', ',') + ' € · rifornimenti salvati: ' + sm.count +
                (diary.last ? ' · ora ' + num1(diary.last.level) + ' l, ' + kmInt(diary.last.km) + ' km' : ''));
            const tm = LOG.tripsMonth(diary, Date.now()), lt = diary.lastClosed;
            ui.text('DIARY_4', 'Viaggi del mese: ' + tm.count + ', ' + num1(tm.km) + ' km, ' + tm.eur.toFixed(2).replace('.', ',') + ' €' +
                (lt ? ' · ultimo viaggio (' + dateText(lt.start) + '): ' + tripText(lt) : ''));
            const rs = diary.refuels;
            for (let i = 0; i < 8; i++) {
                const k = rs.length - 1 - i, r = rs[k], name = 'LOG_' + (i + 1);
                if (!r) { ui.visible(name, false); continue; }
                const lg = LOG.leg(diary, k);
                ui.cells(name, 0, {
                    Text1stRow: dateText(r.at) + '   ·   +' + num1(r.litres) + ' l' + (r.price ? '   ·   ' + (r.litres * r.price).toFixed(2).replace('.', ',') + ' € (' + r.price.toFixed(3).replace('.', ',') + ' €/l)' : '') +
                        (lg ? '   ·   ' + num1(lg.l100) + ' l/100 km' : ''),
                    Text2ndRow: kmInt(r.km) + ' km' + (lg ? ' · ' + kmInt(lg.km) + ' km dal precedente' : '') + ' · ' + (r.where || (r.skipped ? 'distributore non indicato' : 'distributore da indicare')),
                });
                ui.visible(name, true);
            }
            ui.visible('BTN_UNDO', rs.length > 0);
            ui.text('REPORT_INFO', reportMsg || 'Riepilogo spese: percorsi per via di partenza e di arrivo, rifornimenti e totali, in pagina (PDF) e CSV sul telefono');
        }
        /** "Portami lì": a notification on the phone that opens Waze (or Apple Maps) on the station; CarPlay then shows it. */
        let sentTo = null;
        function takeMeThere(s) {
            if (typeof s.lat !== 'number') { render('distributore senza coordinate: premi Aggiorna i prezzi'); return; }
            const ll = s.lat.toFixed(6) + ',' + s.lon.toFixed(6);
            const waze = 'https://waze.com/ul?ll=' + ll + '&navigate=yes', maps = 'https://maps.apple.com/?daddr=' + ll + '&dirflg=d';
            const ok = notifier.alert('Portami lì: ' + (s.brand || 'Pompa bianca') + ' ' + euro(s.price),
                title(s.addr) + ', ' + title(s.comune) + ' (' + kmText(s.km) + '). Tocca per aprire Waze.', ['round_pushpin', 'fuelpump'], 4,
                { click: waze, actions: [{ action: 'view', label: 'Waze', url: waze, clear: true }, { action: 'view', label: 'Mappe', url: maps, clear: true }] });
            sentTo = s.id;
            // also alone on <topic>-portami (its last message is always the last station): the Siri Shortcut "Portami lì"
            // reads it with since=latest and opens Waze, hands-free
            if (http.online()) http.post('/', JSON.stringify({ topic: phone.topic + '-portami', title: (s.brand || 'Pompa bianca') + ' ' + euro(s.price),
                message: waze, click: waze })).catch((e) => log.warn('portami: ' + (e.message || e)));
            log.info('take me there: ' + s.id);
            render(ok ? 'inviato al telefono: tocca la notifica per aprire Waze' : 'notifiche spente nelle impostazioni: attivale per "Portami lì"');
        }
        ui.onClick('BTN_DIARY', () => { renderDiary(); ui.open('DIARY'); });
        /* ---------- the monthly report ---------- */
        let reportBusy = false, reportMsg = '';
        // the streets from the phone onto the trips
        setInterval(() => {
            const pl = phone.places();
            if (pl.length && (diary.trips || []).length && REPORT.placeTrips(diary, pl)) { saveDiary(); log.info('trips: streets added'); }
        }, 30000);
        function sendReport(year, month, why) {
            if (reportBusy) return Promise.resolve(false);
            if (!http.online()) { reportMsg = 'Riepilogo non inviato: auto offline'; renderDiary(); return Promise.resolve(false); }
            reportBusy = true; reportMsg = 'Invio il riepilogo al telefono...'; renderDiary();
            const r = REPORT.build(diary, year, month, Number(settings.get('groupM')) || 300), sm = r.summary, ch = '/' + phone.topic + '-avvisi';
            const msg = sm.trips + ' viaggi · ' + sm.km + ' km · carburante ' + sm.eur.toFixed(2).replace('.', ',') + ' €' +
                (sm.eurKm ? ' · ' + sm.eurKm.toFixed(3).replace('.', ',') + ' €/km' : '') + '. Scarica l\'allegato entro 3 ore (poi ntfy lo cancella; per riaverlo: "report" dal telefono).';
            return http.put(ch, r.html, { title: r.title, message: msg, filename: 'spese-auto-' + r.key + '.html', tags: 'page_facing_up' })
                .then((st) => {
                    if (st !== 200) throw new Error('HTTP ' + st);
                    return http.put(ch, r.csv, { title: r.title + ' (CSV)', message: 'Per Excel o Numbers: percorsi, viaggi e rifornimenti.', filename: 'spese-auto-' + r.key + '.csv', tags: 'bar_chart' });
                })
                .then((st) => {
                    if (st !== 200) throw new Error('HTTP ' + st);
                    log.info('report ' + r.key + ' sent (' + why + '): ' + JSON.stringify(sm));
                    reportMsg = 'Riepilogo di ' + r.title.replace('Spese auto · ', '') + ' inviato al telefono (app ntfy, canale -avvisi)';
                    return true;
                }, (e) => { log.warn('report: ' + (e.message || e)); reportMsg = 'Riepilogo non inviato: ' + (e.message || e); return false; })
                .then((ok) => { reportBusy = false; renderDiary(); return ok; });
        }
        // from the 1st to the 10th: the month before, again every 6 hours (the car on and online) until the phone's script
        // says it saved it ("salvato 2026-11"); without the script (no word ever came), once as before
        setInterval(() => {
            if (settings.get('report') === false) return;
            const d = new Date();
            if (d.getDate() > 10) return;
            const y = d.getMonth() ? d.getFullYear() : d.getFullYear() - 1, m = d.getMonth() ? d.getMonth() - 1 : 11;
            const key = y + '-' + ('0' + (m + 1)).slice(-2);
            if (reportBusy || diary.reportSaved === key) return;
            const script = !!diary.reportSaved;   // the phone has the script: it says when it saved one
            if (diary.reportSent === key && (!script || Date.now() - (diary.reportSentAt || 0) < 6 * 3600 * 1000)) return;
            const any = (diary.trips || []).some((t) => { const s = new Date(t.start); return s.getFullYear() === y && s.getMonth() === m; });
            if (!any) return;
            sendReport(y, m, diary.reportSent === key ? 'again: not saved on the phone yet' : 'new month')
                .then((ok) => { if (ok) { diary.reportSent = key; diary.reportSentAt = Date.now(); saveDiary(); } });
        }, 5 * 60 * 1000);
        ui.onClick('BTN_REPORT', () => { const d = new Date(); sendReport(d.getFullYear(), d.getMonth(), 'button'); });
        ui.onClick('BTN_REPORT_PREV', () => { const d = new Date(), m = d.getMonth(); sendReport(m ? d.getFullYear() : d.getFullYear() - 1, m ? m - 1 : 11, 'button'); });

        ui.onClick('BTN_UNDO', () => { const r = LOG.undo(diary); if (r) { saveDiary(); log.info('refuel removed: ' + r.km + ' km'); } renderDiary(); render(); });
        // the car: tank level and odometer, every 10 s (as Live Data polls KombiIF)
        if (ctx.signals && ctx.signals.watch) {
            ctx.signals.watch(KOMBI, '1', {
                statusRangeTankStatus: (v) => {
                    if (!v) return;
                    const km = v.mileageKilometre, level = v.fluidLevelFuelTank;
                    if (!LOG.valid(km, level)) return;
                    lastLevel = level;
                    const first = !carSignals;
                    carSignals = true;
                    const closedBefore = diary.lastClosed;
                    const what = LOG.reading(diary, km, level, Date.now());
                    const lc = diary.lastClosed;
                    if (lc && lc !== closedBefore) {
                        // closed at this start: sent unless the stop notice already told it (diary.tripNotice: kept across starts)
                        const n = diary.tripNotice;
                        if (!n || n.start !== lc.start || lc.km - n.km >= 1) notifier.alert('Viaggio finito', tripText(lc), ['car'], 2);
                        diary.tripNotice = null;
                    }
                    if (what === 'new') {
                        const r = diary.refuels[diary.refuels.length - 1];
                        notifier.alert('Rifornimento trovato', '+' + num1(r.litres) + ' l a ' + kmInt(r.km) + ' km. In auto tocca il distributore dove hai fatto benzina, così salvo il prezzo.', ['fuelpump'], 3);
                    }
                    if (kmSeen === null || km !== kmSeen) { kmSeen = km; kmChangedAt = Date.now(); }
                    // the range: one notice when it falls under the setting, again only after it went back up
                    const range = typeof v.range === 'number' && v.range > 0 && v.range < 4095 ? v.range : null;
                    if (range !== null) {
                        lastRange = range; diary.lastRange = range;
                        const thr = Number(settings.get('rangeAlert')) || 0;
                        if (thr && range < thr && !diary.rangeAlerted) {
                            diary.rangeAlerted = true;
                            const b = shown[0];
                            notifier.alert('Autonomia ' + range + ' km', (b ? 'Il più economico vicino: ' + euro(b.price) + ' · ' + (b.brand || 'Pompa bianca') + ', ' + title(b.addr) + ' (' + kmText(b.km) + ')' : 'Fai benzina presto.') +
                                (trend ? ' ' + trend.short : ''), ['warning', 'fuelpump'], 4);
                        } else if (thr && range > thr + 30 && diary.rangeAlerted) diary.rangeAlerted = false;
                    }
                    if (what) { log.info('refuel ' + what + ': ' + JSON.stringify(diary.refuels[diary.refuels.length - 1])); saveDiary(); render(); }
                    else if (first) { saveDiary(); render(); }
                    // the last reading is kept at every new km, so a refuel after the car is switched off is found at the next start
                    else if (km !== savedKm) saveDiary();
                    savedKm = km;
                },
            }, log, { pollMs: 10000 }).then((sub) => { log.info('KombiIF: ' + (sub && sub.error ? sub.error : 'watching')); }, (e) => log.warn('KombiIF: ' + e.message));
        }

        /* ---------- 0.14.0: the fuel the engine burns (burn.js, the engine unit read only), into the running trip ---------- */
        const burn = new BURN.Burn({ signals: ctx.signals, log, k: diary.flowK });
        burn.onK = (k) => { diary.flowK = k; };
        if (ctx.signals && ctx.signals.watch && settings.get('burn') !== false) {
            const watchIt = (iface, h, o) => Promise.resolve().then(() => ctx.signals.watch(iface, '1', h, log, o))
                .then((sub) => log.info(iface + ': ' + (sub && sub.error ? sub.error : 'watching')), (e) => log.warn(iface + ': ' + (e && e.message || e)));
            watchIt(CDS, { statusEngineStatus: (v) => burn.engine(v) }, { pollMs: 2000 });
            watchIt(CDS2, { statusInjectionVolume: (v) => { if (v) burn.injection(v.injectionVolumeFuelEngine, Date.now()); } });
            let burnKm = null, burnLogAt = 0;
            setInterval(() => {
                let l = null;
                try { l = burn.tick(); } catch (e) { log.warn('fuel: ' + e.message); }
                if (l === null) return;
                const dk = burnKm !== null && kmSeen !== null && kmSeen >= burnKm ? kmSeen - burnKm : 0;
                burnKm = kmSeen;
                LOG.burn(diary, l, dk);
                if (Date.now() - burnLogAt > 10 * 60 * 1000) { burnLogAt = Date.now(); log.info('fuel: ' + (burn.lph === null ? '-' : burn.lph.toFixed(2)) + ' l/h from ' + (burn.src || '-') + ', this trip ' + ((diary.trip && diary.trip.burned) || 0).toFixed(2) + ' l'); }
            }, 1000);
        }

        /* ---------- 0.14.0: statistics (day, week, month, year) ---------- */
        if (LOG.backfillDays(diary)) { saveDiary(); log.info('stats: days from ' + (diary.trips || []).length + ' trips'); }
        const eurS = (x) => x.toFixed(2).replace('.', ',') + ' €';
        const pct = (a, b) => (b > 0.5 ? (a >= b ? '+' : '−') + Math.round(Math.abs(a - b) / b * 100) + '%' : null);
        const DAYS_IT = ['dom', 'lun', 'mar', 'mer', 'gio', 'ven', 'sab'];
        function statLine(r) {
            return eurS(r.eur) + ' · ' + num1(r.km) + ' km' + (r.l > 0 ? ' · ' + num1(r.l) + ' l' : '') + (r.l100 !== null ? ' · ' + num1(r.l100) + ' l/100 km' : '');
        }
        function cmpLine(r, what) {
            if (!r.prev) return r.n + (r.n === 1 ? ' viaggio' : ' viaggi');
            const p = pct(r.eur, r.prev.eur);
            return r.n + (r.n === 1 ? ' viaggio' : ' viaggi') + ' · ' + what + ': ' + eurS(r.prev.eur) + (p ? ' (' + p + ')' : '');
        }
        const tw = (name, a, b) => ui.cells(name, 0, { Text1stRow: a, Text2ndRow: b });
        function renderStats() {
            const st = LOG.stats(diary, Date.now());
            ui.text('ST_HEAD', 'Spese dai viaggi: litri dal motore o dal consumo, al prezzo dell\'ultimo pieno');
            tw('ST_TODAY', 'Oggi: ' + statLine(st.today), cmpLine(st.today));
            tw('ST_WEEK', 'Settimana: ' + statLine(st.week), cmpLine(st.week, 'stessi giorni della scorsa'));
            tw('ST_MONTH', 'Mese: ' + statLine(st.month), cmpLine(st.month, 'stessi giorni del mese scorso') + ' · media ' + eurS(st.avgDay) + ' al giorno');
            tw('ST_YEAR', 'Anno: ' + statLine(st.year), cmpLine(st.year, 'stesso periodo dell\'anno scorso'));
            st.last7.forEach((d, i) => {
                const dt = new Date(d.at), lab = i === 0 ? 'Oggi' : i === 1 ? 'Ieri' : DAYS_IT[dt.getDay()] + ' ' + dt.getDate() + '/' + (dt.getMonth() + 1);
                tw('ST_D' + (i + 1), lab + ': ' + (d.km > 0 ? eurS(d.eur) : '—'), d.km > 0 ? num1(d.km) + ' km' + (d.l > 0 ? ' · ' + num1(d.l) + ' l' : '') : 'nessun viaggio');
            });
        }
        ui.onClick('BTN_STATS', () => { renderStats(); ui.open('STATS'); });
        setInterval(() => { if (ui.isVisible('STATS')) renderStats(); }, 15000);

        /* ---------- 0.14.0: the home-screen widget (app.json startWidget) ---------- */
        try {
            homewidget.start(ctx, () => {
                const st = LOG.stats(diary, Date.now()), tank = Number(settings.get('tank')) || 42;
                const run = diary.trip && diary.trip.burned > 0 ? diary.trip.burned : 0, pr = LOG.lastPrice(diary);
                const today = st.today.eur + (pr ? run * pr : 0);
                return {
                    label: 'Carburante',
                    value: 'Oggi ' + eurS(today),
                    sub: 'Settimana ' + eurS(st.week.eur) + ' · mese ' + eurS(st.month.eur),
                    sub2: (lastRange ? 'Autonomia ' + lastRange + ' km' : '') + (lastLevel !== null ? (lastRange ? ' · ' : '') + num1(lastLevel) + ' l nel serbatoio' : ''),
                    bar: lastLevel !== null ? lastLevel / tank : null,
                    tone: lastRange && lastRange < (Number(settings.get('rangeAlert')) || 0) ? 'warn' : 'ok',
                    small: ['Oggi ' + eurS(today) + ' · settimana ' + eurS(st.week.eur), lastRange ? 'Autonomia ' + lastRange + ' km' : ''],
                };
            }, { fps: 0.2 });
        } catch (e) { log.warn('widget: ' + e.message); }

        ui.onClick('BTN_REFRESH', () => refresh('button'));
        // the app's log to the phone (app ntfy, channel -avvisi), as a text file
        let logMsg = '';
        ui.onClick('BTN_LOGS', () => sendLogs());
        function sendLogs() {
            if (!http.online()) { logMsg = 'Log non inviati: auto offline'; ui.text('LOG_INFO_PHONE', logMsg); return; }
            const text = APPLOG.tail(ctx.dataDir, 'mas_carburante', 600, ['canale: ' + phone.topic.slice(0, 8) + '…', 'stato: ' + phone.status() + ' · ' + notifier.status(),
                // 0.14.1: the diary as it stands (refuels, trips), for the cases the log lines don't explain
                'versione: ' + ((ctx.spec && ctx.spec.version) || '?'),
                // 0.14.7: where the app's memory goes (Gestione app showed 59 MB): the JS heap, the buffers (pictures, fonts) and the rest
                (() => { const m = process.memoryUsage(), M = (x) => Math.round((x || 0) / 1048576) + ' MB';
                    return 'memoria: totale ' + M(m.rss) + ', heap JS ' + M(m.heapUsed) + ' di ' + M(m.heapTotal) + ', buffer ' + M(m.external) + (m.arrayBuffers != null ? ' (ArrayBuffer ' + M(m.arrayBuffers) + ')' : '') +
                        ', stazioni in zona ' + (zone && zone.stations ? Object.keys(zone.stations).length : 0) + ', prezzi ' + (zone && zone.prices ? Object.keys(zone.prices).length : 0) + ', giorni storico ' + Object.keys(hist.days || {}).length; })(),
                'diario: ' + (diary.refuels || []).length + ' pieni, ' + (diary.trips || []).length + ' viaggi, giorni ' + Object.keys(diary.days || {}).length + ', paidCmdAt ' + (diary.paidCmdAt || '-'),
                'ultimi pieni: ' + JSON.stringify((diary.refuels || []).slice(-3)),
                'viaggio in corso: ' + JSON.stringify(diary.trip || null),
                'ultimo chiuso: ' + JSON.stringify(diary.lastClosed || null),
                'ultimi viaggi: ' + JSON.stringify((diary.trips || []).slice(-4)),
                'ultima lettura: ' + JSON.stringify(diary.last || null),
                '', '=== spazio ===', (() => { const z = sizes(); return 'dati ' + Math.round(z.data / 1024) + ' KB, app intera ' + Math.round(z.app / 1024) + ' KB: ' + z.files.map((x) => x[0] + ' ' + Math.round(x[1] / 1024) + ' KB').join(', ') +
                    '\npiù grandi: ' + z.big.map((x) => x[0] + ' ' + Math.round(x[1] / 1024) + ' KB').join(', ') + '\n' + z.df; })(),
                '', '=== log in memoria (questo avvio) ==='].concat(memLog.slice(-300)));
            ui.text('LOG_INFO_PHONE', 'Invio i log...');
            http.put('/' + phone.topic + '-avvisi', text, { title: 'Log di Carburante', message: 'Ultime righe del log dell\'app (resta scaricabile 3 ore): inoltralo per capire cosa non va.',
                filename: 'carburante-log.txt', tags: 'page_facing_up' }).then((st) => {
                logMsg = st === 200 ? 'Log inviati al telefono (app ntfy, canale -avvisi)' : 'Log non inviati: HTTP ' + st;
            }, (e) => { logMsg = 'Log non inviati: ' + (e.message || e); }).then(() => ui.text('LOG_INFO_PHONE', logMsg));
        }
        ui.onClick('BTN_PHONE', () => openPhone());
        function openPhone() {
            ui.text('PHONE_1', 'Canale della tua auto: ' + phone.topic);
            ui.text('PHONE_2', 'Stato: ' + phone.status() + ' · ' + notifier.status() + ' · Nome nel benvenuto: ' + (who.name || 'nessuno'));
            ui.text('PHONE_TEXT', 'Sull\'iPhone, app Comandi > Automazione > Nuova > CarPlay > Si connette > Esegui subito.\n' +
                'Azioni: 1) Ottieni posizione attuale. 2) Testo: [Latitudine] ; [Longitudine] (dai dettagli della posizione, arrotondati a 3 decimali). ' +
                '3) Ottieni contenuto dell\'URL: https://ntfy.sh/' + phone.topic + ' , metodo POST, corpo: File/Testo con il testo del punto 2.\n' +
                'Notifiche: installa l\'app ntfy e iscriviti al canale ' + phone.topic + '-avvisi (server ntfy.sh).\n' +
                'Widget: app Scriptable, script carburante_widget.js con il canale ' + phone.topic + '.\n' +
                'Vie dei viaggi (per il riepilogo mensile): nel Comando Rapido "CarPlay si connette" usa il testo Latitudine;Longitudine;Via;Città ' +
                '(Via e Città da "Ottieni dettagli della posizione"); aggiungi l\'automazione "CarPlay si disconnette" con le stesse azioni e il testo fine;Latitudine;Longitudine;Via;Città.\n' +
                'Nome nel benvenuto: apri https://ntfy.sh/' + phone.topic + ' nel browser del telefono e invia "nome Massimo" (o il nome che vuoi; "nome -" per toglierlo): arriva in auto entro 30 secondi.\n' +
                'La posizione resta valida 60 minuti; senza, l\'app usa la zona delle impostazioni. Il canale è segreto: non condividerlo (chi lo conosce può leggere la posizione inviata, ntfy.sh la tiene circa 12 ore).');
            ui.text('LOG_INFO_PHONE', logMsg || 'Qualcosa non va? "Invia i log al telefono" e inoltrali: si capisce subito il problema');
            ui.open('PHONE');
        }
        settings.onChange((k) => {
            if ((k === 'zone' || k === 'gps') && !fresh()) refresh(k + ' changed');
            else render();
        });
        render();
        // a moment for the phone's position (phone.js asks at 2 s): one download, around the right place
        setTimeout(() => { if (!fresh()) refresh('start'); }, 6000);
        setInterval(() => { if (!fresh() && !busy) refresh('timer'); }, CHECK_MS);
        // a new position from the phone, farther than MOVE_KM from the stations kept: download them again (not more
        // often than RETRY_MS, a download is ~14 MB on the phone's data)
        let seenPos = null;
        setInterval(() => {
            const p = pos();
            if (!p || (seenPos && p.at === seenPos.at)) return;
            seenPos = p;
            if (!fresh() && !busy && (Date.now() - lastTry > RETRY_MS || (zone && !zone.gps))) refresh('phone position'); else render();
        }, 30000);
        setInterval(() => { if (ui.isVisible('MAIN') && !busy) render(); if (ui.isVisible('DIARY')) renderDiary(); }, 60000);
        // the car stands (the odometer still for 2 minutes, usually parked with the head unit still on): the trip so far to the
        // phone, once (again only after 5 more km); the closed trip at the next start is not sent a second time
        setInterval(() => {
            if (!diary.trip || Date.now() - kmChangedAt < 120000) return;
            const t = LOG.tripPreview(diary);
            const n = diary.tripNotice;
            if (!t || t.km < 1 || (n && n.start === t.start && t.km - n.km < 5)) return;
            diary.tripNotice = { start: t.start, km: t.km };
            saveDiary();
            notifier.alert('Viaggio finito', tripText(t), ['car'], 2);
            render();
        }, 30000);
    },
});
