'use strict';
/**
 * Retrocamera - diagnosi e ripristino della centralina delle telecamere (de.bmw.infotainment.video.cameraproxy.ICAM2Proxy).
 *
 * Nata dopo Side View 0.6.0 su una 118i F40 con la sola retrocamera: dopo la prova della vista posteriore, a ogni
 * avvio la prima retromarcia mostra la telecamera e la seconda "Telecamera guasta". L'app:
 *   - registra dall'avvio dell'auto ogni cambio della centralina (stato, vista, dimensioni e fps dell'immagine), con
 *     l'ora, così si vede cosa cambia tra la prima retromarcia e la seconda; la cronologia resta su disco;
 *   - col pulsante Ripristina si collega come client indiretto (come Side View), chiede la vista di riposo trovata
 *     sull'auto prima delle prove (OFF / RFK_REARVIEW / 0) e si stacca; non tocca le altre prenotazioni.
 * Solo lettura finché non si preme Ripristina. Node 8.
 */
const fs = require('fs');
const path = require('path');
const mgu = require('./kit/mgu');

const ICAM = 'de.bmw.infotainment.video.cameraproxy.ICAM2Proxy';
const WIRE = { CLIENT_INDIRECT: 1 };
const MAX = 16;
const enumName = (v) => (v && typeof v === 'object' ? v.name || v.value : v);
const two = (n) => (n < 10 ? '0' : '') + n;
const hhmmss = (t) => { const d = new Date(t); return two(d.getHours()) + ':' + two(d.getMinutes()) + ':' + two(d.getSeconds()); };
const errText = (e) => String(e && e.message || e).slice(0, 100);

mgu.run({
    async start(ctx) {
        const ui = ctx.ui, log = ctx.log;
        const FILE = path.join(ctx.dataDir || __dirname, 'cronologia.json');
        let events = [];
        try { events = JSON.parse(fs.readFileSync(FILE, 'utf8')) || []; } catch (e) { /* prima volta */ }
        const boot = Date.now();
        let state = '-', ready = '-', stream = '-', px = null, pxErr = null, busy = false, res = '';
        const save = () => { try { fs.writeFileSync(FILE, JSON.stringify(events.slice(-MAX))); } catch (e) { log.warn('salvataggio: ' + e.message); } };
        const add = (what) => {
            events.push({ t: Date.now(), s: what });
            if (events.length > MAX) events = events.slice(-MAX);
            log.info('centralina: ' + what);
            save(); show();
        };
        add('--- avvio dell\'app (' + hhmmss(boot) + ')');

        function show() {
            ui.text('ST_1', 'Centralina: ' + (px ? 'collegata' : pxErr || 'mi collego...') + ' · ' + ready);
            ui.text('ST_2', 'Ora: ' + state + ' · immagine ' + stream);
            ui.text('RES', res || 'Ripristina rimette la centralina a riposo: OFF / RFK_REARVIEW / 0');
            for (let i = 0; i < MAX; i++) {
                const e = events[events.length - 1 - i];
                ui.text('EV_' + (i + 1), e ? hhmmss(e.t) + '  ' + e.s : '');
            }
        }

        const sig = ctx.signals;
        if (!sig || !sig.watch) { pxErr = 'SOME/IP non disponibile'; show(); }
        else {
            sig.watch(ICAM, '1', {
                currentState: (v) => {
                    const s = v && typeof v === 'object' ? enumName(v.application) + ' / ' + enumName(v.mode) + ' / ' + v.perspective : String(v);
                    if (s !== state) { state = s; add('vista ' + s); }
                },
                cameraProxyState: (v) => { const s = String(enumName(v)); if (s !== ready) { ready = s; add('stato ' + s); } },
                streamInfo: (v) => {
                    if (!v || typeof v !== 'object') return;
                    const s = v.imageWidth + 'x' + v.imageHeight + ' ' + v.framesPerSecond + ' fps';
                    if (s !== stream) { stream = s; add('immagine ' + s); }
                },
            }, log, { pollMs: 1000 }).then((r) => {
                if (r.error || !r.proxy) { pxErr = r.error || 'non disponibile'; add('centralina: ' + pxErr); return; }
                px = r.proxy; show();
            }).catch((e) => { pxErr = errText(e); add('centralina: ' + pxErr); });
        }

        const call = (m, a, ms) => sig.call(px, m, a, ms || 8000);
        ui.onClick('BTN_RESET', () => {
            if (busy) return;
            if (!px) { res = 'Centralina non collegata: riprova tra qualche secondo'; show(); return; }
            busy = true; res = 'Ripristino in corso...'; show();
            let cookie = null;
            call('clientAttach', { type: 'CLIENT_INDIRECT' }).catch(() => call('clientAttach', { type: WIRE.CLIENT_INDIRECT }))
                .then((r) => {
                    cookie = r && typeof r === 'object' ? r.cookie : r;
                    add('ripristino: collegata, cookie ' + cookie);
                    return call('changeState', { cookie: cookie, desiredState: { application: 'OFF', mode: 'RFK_REARVIEW', perspective: 0 } });
                })
                .then(() => { add('ripristino: chiesto OFF / RFK_REARVIEW / 0'); return new Promise((r) => setTimeout(r, 1500)); })
                .then(() => call('clientDetach', { cookie: cookie }, 3000))
                .then(() => { add('ripristino: staccata'); res = 'Fatto. Ora prova la retromarcia due volte di fila.'; },
                    (e) => {
                        add('ripristino: errore ' + errText(e)); res = 'Errore: ' + errText(e);
                        if (cookie !== null) call('clientDetach', { cookie: cookie }, 3000).catch(() => null);
                    })
                .then(() => { busy = false; show(); });
        });
        ui.onClick('BTN_CLEAR', () => { events = []; save(); add('cronologia cancellata'); });
        show();
    },
});
