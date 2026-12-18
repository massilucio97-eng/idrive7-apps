'use strict';
let lastPlayChange = 0;   // when the car last said play/pause changed (to see if a button press did anything)
/**
 * Car Lyrics: synced lyrics for whatever the car is playing (Apple Music over CarPlay, Bluetooth, USB),
 * with no Spotify and no phone app. The track and the time in it come from the head unit itself
 * (car/nowplaying.js: BMW's MediaPlayer, CarPlay's instance CarPlayMedia), the lyrics from LRCLIB
 * (stage/lyrics.js, from G's Music), the album art from Apple's iTunes Search API (art/artwork.js).
 *
 * A full-screen page ("fullscreen": true, kit/runtime/fullscreen.js), drawn like Apple Music's lyrics
 * view: the song's artwork blurred behind everything, the cover with the title and a progress line on
 * the left, and the lyrics on the right, big and bold, the line being sung bright and the rest faded,
 * gliding up line by line. Header tabs: Lyrics, Probe (every value the car reports), Settings.
 * Where the kit can't run the screen (software renderer) the HMI's bar buttons do the same jobs.
 *
 * Timing: the car sends the time in the song about once a second (currentItemTime.elapsed, ms). The page
 * runs its own clock between those, pulled gently toward each new value, so the lyrics move smoothly
 * and never jump; paused, it stops. Only a source that sends no time falls back to timing the song from
 * when it changed (and the Sync button).
 *
 * Read-only toward the car: it subscribes to and reads fields, never calls a method or writes a value.
 *
 * Node 8 only (the car's version): no ?. ?? import, object spread, flat(), class fields, optional catch
 * binding. Nothing may throw out of a callback: every callback goes through guard().
 */
const fs = require('fs');
const path = require('path');
const mgu = require('./kit/mgu');
const arabic = require('./kit/arabic');
const G = require('./kit/gauges');
const FS = require('./kit/fullscreen');
const record = require('./kit/record');
const fonts = require('./kit/fonts');
const pack = require('./kit/pack');
const NP = require('./nowplaying');
const LyricsLib = require('./lyrics');
const ART = require('./artwork');
const http = require('./http');
const TR = require('./translate');
const WD = require('./words');
const HW = require('./kit/homewidget');
const { HudLyrics } = require('./hudlyrics');

const VERSION = '1.0.0';
const HOMEPAGE = 'https://github.com/massilucio97-eng/idrive7-apps';
const W = 1600, H = 520;
const IFACES = [
    { iface: 'de.bmw.infotainment.a4a.carplay.CarPlayManager', instances: ['CarPlayManagerInst1'] },
    // only what the song, its time and play / pause come in: CarPlay and the two Bluetooth phones, and the HMI's own
    // media screen as the fallback (all ~8 sources x 31 fields kept vsomeipd busy)
    { iface: 'de.bmw.infotainment.entertainment.mediaplayer.MediaPlayer', instances: ['CarPlayMedia', 'ExternalDeviceBtA', 'ExternalDeviceBtB'], only: true,
        fields: ['currentItemMetadata', 'currentItemTime', 'currentItemId', 'playerState', 'playbackSpeed'] },
    { iface: 'de.bmw.infotainment.hmi.hmimediastate.HmiMediaState', instances: ['HMI_CID'], only: true, fields: ['mainMenuMetadata', 'playerMetadata', 'trackProgress'] },
];
// pixel picture ids (record.setImage): two sets, so the last song's pictures stay while the new ones fade in over them
// blobs: 4 ids from blob. The third and fourth sets (Dec 18) hold the next and the previous song's pictures, sent to the
// renderer ahead of the skip
const SLOTS = [{ art: 41, bg: 42, bg2: 43, blob: 44 }, { art: 61, bg: 62, bg2: 63, blob: 64 }, { art: 81, bg: 82, bg2: 83, blob: 84 }, { art: 101, bg: 102, bg2: 103, blob: 104 }];
const SETS = [0, 1, 2, 3];
const ids = (a) => (a && a.ids) || SLOTS[0];
const ART_FADE_MS = 320;          // a new song's cover and background fade in over the last one's (650 felt slow next to BMW's widget, Dec 6)
const LYR_IN_MS = 320;            // (with ART_FADE_MS: a skip's new lyrics and cover finish fading in together)
// a skip: the last song stays on screen as it was until the new cover is ready, up to this long, then the title, lyrics,
// cover and background change together (Dec 8, Aref: the new title and lyrics came with the last song's cover, the new
// cover a second or two later). Under about a second nothing should show a wait (Nielsen's 1 s limit)
const SWAP_HOLD_MS = 400;        // (1000 till Dec 15: the flip now starts at once, the cover turns in when it's ready)
const LOADING_QUIET_MS = 1200;     // a song's lyrics still loading this long after it started: say so (before: nothing)            // the lyrics (or a message) fade in when they arrive
const SUB_IN_MS = 600;            // a translation fades in under its line
const SLOW_MS = 1000 / 30;        // nothing moving fast: 30 frames a second (the head unit is busy); 60 in transitions
const WORD_MS = 1000 / 40;        // a word lighting (and nothing faster moving): 40 frames a second
const FRAME_MS = 1000 / 60;       // the animation clock's step: up to 60 different frames a second while lines glide (identical frames still aren't sent)
const LEAD_MS = 250;              // a line lights up this much before its time (reading takes a moment); its words don't:
                                  // they light on the song's own time (Dec 8, Aref: the first word lit before it was sung)
const GLIDE_MS = 620;             // the lyrics glide to the next line over this long
const STAGGER_MS = 45;            // ... each line below a little after the one above (Apple Music's ripple)
const FADE_MS = 320;              // a line brightens (and the last one fades) over this long
const NUDGE = 0.3;                // share of a big gap to a new time from the car that the clock takes (over SLEW_MS)
// the car's time comes in ~0.45 s steps (Dec 2: elapsed 9473 / 9925 / 10372 / 10826): a smaller gap is that rounding,
// not drift, so the clock takes only a little of it, and every correction is spread over SLEW_MS (an instant nudge
// made the word light shudder a few times a second)
const NOISE_MS = 600, NOISE_NUDGE = 0.08, SLEW_MS = 1200;
const SNAP_MS = 1500;             // a gap bigger than this (a seek, a skip back) is jumped, not glided
const HOLD_MS = 4000;             // the clock runs at most this far past the car's last time
const IDLE_MS = Number(process.env.CARLYRICS_IDLE_MS) || 60000;   // off screen this long (tests shorten it): the app goes idle (no subscriptions, no timers)
const REPORT_MS = 60000;          // carlyrics-probe.txt is written again this often (when anything changed)
// the lyrics as Apple Music on a Mac draws them: big bold text, wrapped; the line being sung full white,
// the ones to come at 40 %, the ones sung at 25 %, both softly blurred, more the further they are
const LYR = { size: 50, lh: 60, gap: 24, max: 4 };   // text size, line height, gap between lines, wrapped lines at most (Settings > Lyrics size)
const LYR_SIZES = { small: 42, medium: 50, large: 58, huge: 66 };
const COVER_SIZES = { small: 0.8, medium: 1, large: 1.15 };
const NEXT_A = 0.4, PAST_A = 0.25;                  // brightness of the lines to come and of the lines sung
const BLUR_PX = 1.2, BLUR_MAX = 3.6;                // blur radius per line away from the one being sung, and at most

const WHITE = '#ffffff';
const easeOut = (e) => 1 - Math.pow(1 - Math.max(0, Math.min(1, e)), 3);
// a skip: the cover flips like a card, as in Apple's StandBy (Dec 14, Aref): it turns 180 degrees about its vertical
// middle, the last song's cover on its front, this one's on its back; next turns one way, back the other. Drawn in
// FLIP_STRIPS vertical strips, each its own height (the near side taller: perspective FLIP_PERSP), so the turn reads as
// 3D on a renderer that only draws upright pictures; the face darkens as it turns. The picture's slow work (the sharp
// decode, the colour blobs) waits until it has landed (artwork.js fullDelay / blobsDelay), so the flip never stutters
const FLIP_MS = 600, FLIP_STRIPS = 16, FLIP_PERSP = 0.17, FLIP_LIFT = 0.06;
const FLIP_PX = 240;             // the strips' picture (the cover itself is ART_PX 480)
const stripId = (k, i) => 200 + k * 20 + i;          // each picture set's cover, cut in FLIP_STRIPS strips
const slotOf = (a) => Math.max(0, a && a.ids ? SLOTS.indexOf(a.ids) : 0);
const easeInOut = (e) => { e = Math.max(0, Math.min(1, e)); return e < 0.5 ? 4 * e * e * e : 1 - Math.pow(-2 * e + 2, 3) / 2; };
const mmss = (ms) => { const s2 = Math.max(0, Math.floor(ms / 1000)); return Math.floor(s2 / 60) + ':' + (s2 % 60 < 10 ? '0' : '') + (s2 % 60); };

/** Cut s to fit width w at size (an ellipsis when cut). */
function fit(cv, s, size, w, opt) {
    s = LyricsLib.fold(String(s || ''));
    const o = Object.assign({ literal: true }, opt || {});
    if (cv.textWidth(s, size, o) <= w) return s;
    let lo = 0, hi = s.length;
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (cv.textWidth(s.slice(0, mid) + '...', size, o) <= w) lo = mid; else hi = mid - 1; }
    return s.slice(0, lo).replace(/\s+$/, '') + '...';
}
/** Word-wrap s to lines of at most w px (at most max lines; the last one cut). */
function wrap(cv, s, size, w, max, opt) {
    const o = Object.assign({ literal: true }, opt || {});
    const words = LyricsLib.fold(String(s || '')).split(/\s+/).filter(Boolean), out = [];
    let cur = '';
    words.forEach((word) => {
        const next = cur ? cur + ' ' + word : word;
        if (!cur || cv.textWidth(next, size, o) <= w) cur = next; else { out.push(cur); cur = word; }
    });
    if (cur) out.push(cur);
    if (max && out.length > max) { const rest = out.slice(max - 1).join(' '); out.length = max - 1; out.push(fit(cv, rest, size, w, opt)); }
    return out;
}
/** The page with no song: near-black glass, no colour of its own. */
const NO_SONG = { top: '#16171b', bottom: '#060607', glow: '#22232a', art1: '#2a2b31', art2: '#16171b' };
/** Colours for a song without artwork, from its name (each song its own). */
function nameColours(seed) {
    let h = 0;
    for (let i = 0; i < seed.length; i++) h = (h * 31 + seed.charCodeAt(i)) >>> 0;
    const hue = h % 360, hsl = (hh, ss, ll) => {
        const a = ss * Math.min(ll, 1 - ll), f = (n) => { const k = (n + hh / 30) % 12; const v = Math.round(255 * (ll - a * Math.max(-1, Math.min(k - 3, 9 - k, 1)))); return ('0' + v.toString(16)).slice(-2); };
        return '#' + f(0) + f(8) + f(4);
    };
    return { top: hsl(hue, 0.5, 0.24), bottom: hsl((hue + 35) % 360, 0.55, 0.08), glow: hsl((hue + 330) % 360, 0.7, 0.42), art1: hsl(hue, 0.6, 0.5), art2: hsl((hue + 45) % 360, 0.65, 0.28) };
}

mgu.run({
    async start(ctx) {
        const { ui, settings, log } = ctx;
        const guard = (name, fn) => function () {
            try { return fn.apply(this, arguments); } catch (e) { log.error('error in ' + name + ': ' + (e && e.stack || e)); return undefined; }
        };
        try {
            const net = http.client(ctx.dataDir);
            const request = (m, h, p, hd) => net.request(m, h, p, hd);
            const lyrics = new LyricsLib.Lyrics(request, log, 'CarLyrics/' + VERSION + ' (iDrive 7 head-unit app; ' + HOMEPAGE + ')', path.join(ctx.dataDir, 'lyrics'));   // kept on disk: offline next time
            // covers kept on disk (replays show at once); the sharp decode and the colour blobs after the cover's slide (Dec 14)
            const artwork = new ART.Artwork(request, log, undefined, { dir: path.join(ctx.dataDir, 'covers'), waitUntil: () => flipEnd, trustReady: true });   // (offload: true, the decoder process, was 2-9 s a cover on the car, Dec 15: off)
            // songs not in English: the homelab translates them live, lines arriving as they're written (stage/translate.js)
            // a song the homelab's pack hasn't heard: its real timing asked for as it plays (stage/words.js)
            const words = new WD.Words((m, h, p, hd, b) => net.request(m, h, p, hd, b), log, ctx.dataDir, path.join(ctx.dataDir, 'lyrics'), LyricsLib.Lyrics.diskKey);
            const translator = new TR.Translator((m, h, p, hd, b) => net.request(m, h, p, hd, b), log, ctx.dataDir, path.join(ctx.dataDir, 'lyrics'), LyricsLib.Lyrics.diskKey);
            const np = new NP.NowPlaying(ctx.signals, log, IFACES);
            // Inter (OFL), the open look-alike of Apple's SF Pro: data/fonts/, baked by tools/bake_fonts.py
            let F_BOLD = 'bold', F_MED = 'label';
            try {
                const dirs = [path.join(__dirname, 'fonts'), path.join(__dirname, 'data', 'fonts')];
                const src = pack.open(fs.existsSync(dirs[0] + '.pack') || fs.existsSync(dirs[0]) ? dirs[0] : dirs[1]);
                if (fonts.register('cl_bold', src.json('cl_bold.json'))) F_BOLD = 'cl_bold';
                if (fonts.register('cl_med', src.json('cl_med.json'))) F_MED = 'cl_med';
            } catch (e) { log.warn('fonts: ' + e.message); }
            log.info('fonts: ' + F_BOLD + ', ' + F_MED);
            let catalog = { error: 'not read yet', hits: [] };
            let toast = null;
            const say = (text, ms) => { toast = { text: text, at: Date.now(), until: Date.now() + (ms || 3000) }; };
            // the volume: BMW's own bar doesn't show over the full-screen page, so a pill of our own (volumeChanged, below)
            const vol = { last: null, show: null };
            const VOL_MAX = 60, VOL_HOLD_MS = 1800;

            /* ---------- the track, and the clock that follows the car's time in it ---------- */
            let cur = null;           // { key, title, artist, album, duration, playing }
            const songsSeen = [];     // the songs played, oldest first (the last: this one): Previous goes back one
            let flipIds = 0;          // one per song change (a corrected artist isn't one): each turns the cover once
            let songDir = 1;          // the last change: 1 on to the next song, -1 back to the one before
            let clk = null;           // { pos, at, playing, last }: the song's time pos (ms) at at (ms epoch)
            let idle = false;         // off screen a minute: subscriptions closed (see "idle off screen" below)
            let startAt = Date.now(); // a source with no time of its own: when the song (probably) began
            const slewOf = (now) => (clk.slew ? clk.slew.amt * Math.max(0, Math.min(1, (now - clk.slew.at) / SLEW_MS)) : 0);
            const clockAt = (now) => clk.pos + (clk.playing ? Math.min(now - clk.at, HOLD_MS) : 0) + slewOf(now);
            const clkStats = { n: 0, gap: 0, at: Date.now() };
            const follow = () => {
                const t = np.track();
                if (!t) return;
                const key = t.title + '|' + t.artist;
                if (!cur || cur.key !== key) {
                    // the car sometimes sends a new title with the last song's artist first, the artist a moment later
                    // (Dec 15): the same title within 2 s is that song, corrected: its history entry and its flip stay
                    const fix = cur && cur.title === t.title && Date.now() - cur.since < 2000;
                    if (fix) songsSeen.pop();
                    // which way: back to the song before this one (the Previous button), or on (Next, or the song ending)
                    if (fix) songsSeen.push(key);
                    else if (songsSeen.length >= 2 && songsSeen[songsSeen.length - 2] === key) { songDir = -1; songsSeen.pop(); }
                    else { songDir = 1; songsSeen.push(key); if (songsSeen.length > 50) songsSeen.shift(); }
                    // the length the car sends with a new title is often still the last song's (Makrehtosh came as 171 s
                    // after a 171 s song, 221 s after a 224 s one; it is 214 s): it counts once it differs from the last
                    // song's or comes with this song's first time update (below)
                    const last = cur ? cur.duration : 0;
                    const fid = fix ? cur.flipId : ++flipIds;
                    cur = { key: key, title: t.title, artist: t.artist, album: t.album, duration: t.duration && t.duration !== last ? t.duration : 0, playing: true, since: Date.now(), lastLen: last, from: t.from, flipId: fid };
                    if (cur.duration) log.info('track length: "' + cur.title + '" by "' + cur.artist + '" = ' + cur.duration + ' ms');
                    clk = null; startAt = Date.now();
                    log.info('track: "' + t.title + '" by "' + t.artist + '" on "' + (t.album || '') + '" (' + Math.round((t.duration || 0) / 1000) + ' s) from ' + t.from);
                }
                if (t.from && /MediaPlayer\//.test(t.from)) cur.from = t.from;
                if (t.duration && t.duration !== cur.duration) {
                    const fresh = t.duration !== cur.lastLen || (t.position != null && t.position < 20000 && (t.positionAt || Date.now()) > cur.since);
                    if (fresh) { cur.duration = t.duration; log.info('track length: "' + cur.title + '" by "' + cur.artist + '" = ' + t.duration + ' ms'); }   // (the homelab's pack uses it)
                }
                if (t.album) cur.album = t.album;
                if (t.cover) cur.cover = t.cover;
                const playing = t.direct ? !!t.playing : true;
                if (cur.playing !== playing) lastPlayChange = Date.now();
                cur.playing = playing;
                if (t.position === null || t.position === undefined) return;
                const at = t.positionAt || Date.now();
                if (!clk) { clk = { pos: t.position, at: at, playing: playing, last: t.position }; return; }
                if (t.position === clk.last && playing === clk.playing) return;
                const predicted = clockAt(at), gap = t.position - predicted;
                // a seek, a skip back, a pause or a resume: jump; else glide toward the car's time
                if (!playing || !clk.playing || Math.abs(gap) > SNAP_MS) { clk.pos = t.position; clk.slew = null; }
                else {
                    // fold what's already applied, then glide the share of this gap in
                    clk.pos = predicted;
                    clk.slew = { amt: gap * (Math.abs(gap) < NOISE_MS ? NOISE_NUDGE : NUDGE), at: at };
                }
                clk.at = at; clk.playing = playing; clk.last = t.position;
                // how often the car's time comes and how far off it is (once a minute)
                clkStats.n++; clkStats.gap += Math.abs(gap);
                if (Date.now() - clkStats.at > 60000) {
                    log.info('clock: ' + clkStats.n + ' time updates in ' + Math.round((Date.now() - clkStats.at) / 1000) + ' s, mean gap ' + Math.round(clkStats.gap / clkStats.n) + ' ms');
                    clkStats.n = 0; clkStats.gap = 0; clkStats.at = Date.now();
                }
            };
            np.onChange(guard('change', follow));
            // the song's lyrics: looked up once its real length is known (it picks LRCLIB's version), or after 3 s without one
            const lyricsNow = () => (!cur.duration && Date.now() - (cur.since || 0) < 3000 ? { state: 'loading' }
                : lyrics.get({ title: cur.title, artist: cur.artist, album: cur.album, duration: cur.duration }));
            const offset = () => Number(settings.get('offset')) || 0;
            const position = (now) => (clk ? clockAt(now || Date.now()) : (now || Date.now()) - startAt) + offset();
            const sync = () => { startAt = Date.now(); say('Sincronizzato: la canzone parte ora'); };
            ui.onClick('BTN_SYNC', guard('sync', sync));

            /* ---------- artwork: uploaded to the renderer once per song ---------- */
            let lastArt = null, artState = null;
            const slotVer = [null, null, null, null];         // the artwork version in each picture set
            const slotBlobs = [null, null, null, null];       // ... and whose blobs it holds
            const stripSong = [null, null, null, null], stripVer = [-1, -1, -1, -1];   // ... and whose flip strips (by song; -1: being cut)
            // the next and the previous song's pictures held ahead of a skip: { k, ver, key, send: [image ids still to send] }
            const stages = { next: null, prev: null };
            const stagedIn = (k) => (stages.next && stages.next.k === k) || (stages.prev && stages.prev.k === k);
            /** A cover cut in FLIP_STRIPS strips of a FLIP_PX copy (every ART_PX / FLIP_PX-th pixel: ~5 ms). */
            function cutStrips(k, src) {
                const P = FLIP_PX, w = P / FLIP_STRIPS, step = ART.ART_PX / P, SW = ART.ART_PX;
                for (let i = 0; i < FLIP_STRIPS; i++) {
                    const st = new Uint8Array(w * P * 4);
                    for (let row = 0; row < P; row++) {
                        const sr = row * step * SW;
                        for (let c = 0; c < w; c++) {
                            const si = (sr + (i * w + c) * step) * 4, di = (row * w + c) * 4;
                            st[di] = src[si]; st[di + 1] = src[si + 1]; st[di + 2] = src[si + 2]; st[di + 3] = src[si + 3];
                        }
                    }
                    record.setImage(stripId(k, i), w, P, st);
                }
            }
            let newCover = false;
            /** The picture sets something on screen uses now: the cover, a flip's front, the backdrop and what fades out. */
            function setsInUse() {
                const u = new Set(), add = (a) => { if (a && a.ids) u.add(slotOf(a)); };
                const fr = flipNow(Date.now());
                if (fr && slide && slide.prev) add(slide.prev.a);
                add(cov.a); if (cov.from) add(cov.from.a); add(back.a); if (backPrev) add(backPrev.a); add(lastArt);
                return u;
            }
            /**
             * The next song's pictures into a free set, then to the renderer one a frame at quiet moments (Dec 18: a skip
             * to it then sends nothing: the decode, backdrops, blobs and strips were already done by the prefetch, and the
             * upload the car's renderer took up to 0.75 s for happens beforehand, a picture at a time).
             */
            function stage(which, track) {
                if (!track || !cur || (track.title === cur.title && track.artist === cur.artist)) return;
                const st = stages[which], key = track.title + '|' + track.artist;
                if (st && st.key === key) return;                                     // (already held)
                const e = artwork.cache.get(ART.Artwork.key(track));
                if (!e || e.state !== 'ready' || e.soft || !e.cover || !e.blur || !e.blobs) { if (process.env.STAGE_DEBUG) log.info('stage ' + which + ': not ready (' + (e ? e.state + (e.soft ? ' soft' : '') + (e.blobs ? '' : ' no blobs') : 'not in the cache') + ')'); return; }
                const have = slotVer.indexOf(e.ver);
                if (have >= 0) {
                    // its pictures are in a set already (the previous song: the set it was shown from): held there, nothing to send
                    if (have !== slotOf(lastArt)) { stages[which] = { k: have, ver: e.ver, key: key, send: [] }; log.info(which + ' song held: "' + track.title + '" in set ' + have + ' (already sent)'); }
                    return;
                }
                const used = setsInUse(), other = stages[which === 'next' ? 'prev' : 'next'];
                const k = [3, 2, 0, 1].find((i) => !used.has(i) && !(other && other.k === i));
                if (k === undefined) return;
                const sl = SLOTS[k];
                record.setImage(sl.art, ART.ART_PX, ART.ART_PX, e.cover);
                record.setImage(sl.bg, ART.BG_W, ART.BG_H, e.blur); record.setImage(sl.bg2, ART.BG_W, ART.BG_H, e.blur2);
                e.blobs.forEach((b, i) => record.setImage(sl.blob + i, ART.BLOB_PX, ART.BLOB_PX, b));
                slotVer[k] = e.ver; slotBlobs[k] = e.ver; e.ids = sl;
                cutStrips(k, e.cover); stripSong[k] = key; stripVer[k] = e.ver;
                const send = [sl.art, sl.bg, sl.bg2, sl.blob, sl.blob + 1, sl.blob + 2, sl.blob + 3];
                for (let i = 0; i < FLIP_STRIPS; i++) send.push(stripId(k, i));
                stages[which] = { k: k, ver: e.ver, key: key, send: send };
                log.info(which + ' song staged: "' + track.title + '" in set ' + k + ' (' + send.length + ' pictures to send ahead)');
            }
            const artFor = () => {
                if (!cur) return null;
                const a = artwork.get({ title: cur.title, artist: cur.artist, album: cur.album, cover: cur.cover });   // cover: the car's own file
                // not ready yet: the song's own colours (cover placeholder and background), never the last song's art
                artState = a.state;
                if (a.state !== 'ready') return (lastArt = null);
                lastArt = a;
                let k = slotVer.indexOf(a.ver);
                ['next', 'prev'].forEach((w) => { const st = stages[w]; if (k >= 0 && st && st.k === k) { log.info(w + ' song: its pictures were ready (' + (st.send.length ? st.send.length + ' still to send' : 'all sent ahead') + ')'); stages[w] = null; } });
                if (k < 0) {
                    // into the set the picture on screen isn't using (that one stays for the fade)
                    // (a flip's front still turning away is on screen too: never into its set, Dec 14)
                    // (three sets, Dec 18: not one on screen, under a flip or a fade, nor the next song's staged one if it can be
                    // helped)
                    const used = setsInUse();
                    k = SETS.find((i) => !used.has(i) && !stagedIn(i)); if (k === undefined) k = SETS.find((i) => !used.has(i)); if (k === undefined) k = 0;
                    ['next', 'prev'].forEach((w) => { if (stages[w] && stages[w].k === k) stages[w] = null; });
                    const sl = SLOTS[k];
                    record.setImage(sl.art, ART.ART_PX, ART.ART_PX, a.cover);
                    newCover = true;      // (its first frame is timed: artwork timing, below)
                    // its strips, for the flip: once per song (its first picture: mid-turn a soft one doesn't show), cut
                    // after this frame (Dec 15: every picture, in the frame, cost the busy car ~20-30 ms a cover); a face
                    // whose strips aren't cut yet is drawn whole (flipFace)
                    if (stripSong[k] !== (cur && cur.key)) {
                        stripSong[k] = cur && cur.key; stripVer[k] = -1;
                        const src = a.cover, ver = a.ver, kk = k;
                        setTimeout(() => { if (slotVer[kk] === ver) { const t0 = Date.now(); cutStrips(kk, src); stripVer[kk] = ver; log.info('artwork timing: flip strips cut in ' + (Date.now() - t0) + ' ms'); } }, 0);
                    } else if (stripVer[k] !== -1) stripVer[k] = a.ver;      // (the same song's sharper picture: its strips stay)
                    record.setImage(sl.bg, ART.BG_W, ART.BG_H, a.blur);
                    record.setImage(sl.bg2, ART.BG_W, ART.BG_H, a.blur2);
                    slotVer[k] = a.ver; slotBlobs[k] = null;
                }
                // the blobs come a moment after the cover (artwork.js): into its set once they're there
                if (a.blobs && slotBlobs[k] !== a.ver) { const sl = SLOTS[k]; a.blobs.forEach((b, i) => record.setImage(sl.blob + i, ART.BLOB_PX, ART.BLOB_PX, b)); slotBlobs[k] = a.ver; }
                a.ids = SLOTS[k];
                return a;
            };

            /* ---------- smooth changes: what's on screen, what it fades from, and the frame pace ---------- */
            let back = { a: null, P: null, key: '' }, backPrev = null, backAt = 0;
            let busyUntil = 0, lastDrawAt = 0, wordUntil = 0;
            let lyrShown = null, lyrAt = 0;        // the lyrics entry on screen, and when it came
            const busy = (until) => { if (until > busyUntil) busyUntil = until; };
            /** the background and cover to show: a change starts a crossfade from the last ones */
            let flipEnd = 0;       // when the running flip lands (artwork.js waits till then for its slow work)
            let slide = null;      // the flip: { dir, at, th0 (start angle), ms, prev: { a, P } } (the cover on its front)
            /** The flip now: { th (its angle, th0..180 degrees as radians), front (the first face still showing) }, or null. */
            function flipNow(now) {
                if (!slide || now - slide.at >= slide.ms) return null;
                const u = (now - slide.at) / slide.ms;
                // from flat: ease in and out; carried on from a turn already moving: ease out (no stop at the hand-over)
                const e = slide.th0 === 0 ? easeInOut(u) : easeOut(u), th = slide.th0 + (Math.PI - slide.th0) * e;
                return { th: th, front: th < Math.PI / 2 };
            }
            /**
             * A song change: the cover turns, every time (Dec 15, Aref: "sometimes ... it just transitions"; it only turned
             * once the new cover was ready: a slow one swapped to the tile instead), Previous the other way. From the
             * cover on screen (cov) to this song's, or its tile till that's ready (it fades in on the back after).
             * Fast skips (Dec 14): never a jump. The last cover still turning away (first half): this song just becomes
             * its back, the turn goes on. A face already turning in (second half): it carries on turning, through flat,
             * away, and the newest comes in behind it, at the same speed.
             */
            function startFlip(now) {
                const run = flipNow(now);
                if (run && run.front) { /* the turn goes on; the back face is whatever is current */ }
                else if (run) {
                    const th0 = run.th - Math.PI;
                    slide = { dir: slide.dir, at: now, th0: th0, ms: Math.max(320, FLIP_MS * (Math.PI - th0) / Math.PI), prev: { a: cov.a } };
                } else slide = { dir: songDir, at: now, th0: 0, ms: FLIP_MS, prev: { a: cov.a } };
                busy(now + slide.ms);
                flipEnd = slide.at + slide.ms + 100;
            }
            let flipSeen = null;      // the song change (flipId) the cover last turned for
            /**
             * The cover on screen outside a flip: { key, a (null: the tile), from (what it fades from), at }. A change
             * without a turn (the tile to the cover, soft to sharp) crossfades; after a turn it's what landed.
             */
            let cov = { key: null, a: null, from: null, at: 0 };
            function coverKey(a) { return a ? 'a' + a.ver : 'tile:' + (cur ? cur.key : ''); }
            let covSeenAt = 0;
            function coverDraw(cv, now, x, y, s, r, a, P, run) {
                const key = coverKey(a);
                covSeenAt = now;
                if (run) { cov = { key: key, a: a, from: null, at: now }; return false; }
                if (key !== cov.key) { cov = { key: key, a: a, from: cov.key ? { a: cov.a } : null, at: now }; busy(now + ART_FADE_MS); }
                const f = cov.from ? easeInOut(Math.min(1, (now - cov.at) / ART_FADE_MS)) : 1;
                const one = (fa) => { if (fa) cv.image(ids(fa).art, x, y, s, s); else loadingArt(cv, x, y, s, r, P, now); };
                if (f < 1) { const base = cv.fade(); one(cov.from.a); cv.fade(base * f); one(a); cv.fade(base); }
                else { cov.from = null; one(a); }
                return true;
            }
            function setBack(a, P, now) {
                const key = a ? 'a' + a.ver : 'p' + (cur ? cur.title + '|' + cur.artist : '');
                if (key === back.key) { back.P = P; return; }
                const song = cur ? cur.key : '';
                // a skip while the last crossfade still runs (fast skipping): keep blending from the picture that was fully
                // shown to the newest, instead of a new crossfade from a half-faded one (Dec 6: fast skips looked jumpy)
                if (backPrev && now - backAt < ART_FADE_MS) { back = { a: a, P: P, key: key, song: song }; busy(backAt + ART_FADE_MS); return; }
                backPrev = back.key ? back : null;
                back = { a: a, P: P, key: key, song: song }; backAt = now;
                busy(now + ART_FADE_MS);
            }
            const backFade = (now) => (backPrev ? easeInOut((now - backAt) / ART_FADE_MS) : 1);
            function backdropX(cv, now, fullH, x0) {
                const f = backFade(now), base = cv.fade();
                if (f < 1) { backdrop(cv, backPrev.a, now, backPrev.P, fullH, x0); cv.fade(base * f); }
                backdrop(cv, back.a, now, back.P, fullH, x0);
                cv.fade(base);
            }
            /**
             * While the cover loads (past SWAP_HOLD_MS): a still glass tile, no colour of its own (the song's colours read as
             * a random green or pink screen) and no moving light (Dec 8, Aref: the sweep over a blank tile looked off);
             * the cover fades in over it when it's ready.
             */
            function loadingArt(cv, x, y, s, r, P, now) {
                cv.roundRect(x, y, s, s, r, G.withAlpha(WHITE, 0.08));
                cv.strokeRoundRect(x, y, s, s, r, 1, G.withAlpha(WHITE, 0.14));
            }

            /** the last song's cover under the new one while they crossfade; returns the level to put back (or null) */
            function coverFadeFrom(cv, now, draw) {
                const f = backFade(now);
                if (f >= 1 || !backPrev || !backPrev.P) return null;
                const base = cv.fade();
                draw(backPrev.a, backPrev.P);
                cv.fade(base * f);
                return base;
            }

            /* ---------- the page ---------- */
            FS.setup(ctx);                            // where the kit runs the screen: the page's own buttons and tabs
            let probe = false;                        // the Probe tab
            if (ctx.onTab) ctx.onTab(guard('tab', (i) => { probe = i === 1; page = 0; vpage = 0; showButtons(); }));

            /** The layout in the safe area A: the cover centred in the left half, the lyrics in the right half. */
            // 0.5.1-0.5.3 kept the arrangement in 'layout', which is the kit's (full screen or BMW's frame): moved over
            // 0.9.0: the old drift becomes the stronger Apple Music flow for anyone who had it on (once)
            try { if (settings.get('bg_motion') === 'drift' && !settings.get('_flowV')) { settings.set('bg_motion', 'flow'); settings.set('_flowV', 1); log.info('settings: drift -> flow'); } } catch (e) { /* */ }
            try { if (settings.get('layout') === 'side') { settings.set('arrangement', 'side'); settings.set('layout', 'full'); log.info('settings: arrangement moved out of layout'); } } catch (e) { /* */ }
            const glassOn = () => settings.get('style') !== 'classic';
            const sideOn = () => settings.get('arrangement') === 'side';   // ('layout' is the kit's own: full screen or not)      // a big cover, the lyrics beside it
            /** iOS 26 Apple Music: a glass capsule with the cover and names top left, the lyrics full width under it,
             * a slim glass progress pill at the bottom, a round ⋯ glass button top right (Settings). */
            function geoGlass(A) {
                const top = A.y + 120, bottom = A.bottom - 64;
                return { A: A, glass: true, LX: A.x + 48, LW: A.w - (controlsOn() ? 152 : 96), top: top, bottom: bottom };
            }
            function glassRect(cv, x, y, w, h, r) {
                // Liquid Glass on a blurred backdrop: a light frosted fill, a brighter rim, a highlight along the top;
                // Classic: a plain dark pill
                if (!glassOn()) { cv.roundRect(x, y, w, h, r, G.withAlpha('#000000', 0.35)); return; }
                cv.roundRect(x, y, w, h, r, G.withAlpha(WHITE, 0.12));
                cv.strokeRoundRect(x, y, w, h, r, 1, G.withAlpha(WHITE, 0.3));
                cv.roundRect(x + r * 0.6, y + 1.5, w - r * 1.2, 1.5, 1, G.withAlpha(WHITE, 0.35));
            }
            function openSettings() { try { const b = ui.rhmi && ui.rhmi.getByName('BTN_SETTINGS'); if (b && b.emit) b.emit('action', {}); } catch (e) { log.warn('settings: ' + e.message); } }
            /** ⋯ (Settings), a round glass button top right: there's no Settings tab in the header. */
            function moreButton(cv, A) {
                const d = 64, mx = A.right - 24 - d, my = A.y + 24;
                glassRect(cv, mx, my, d, d, d / 2);
                for (let k = -1; k <= 1; k++) cv.circle(mx + d / 2 + k * 13, my + d / 2, 4, WHITE);
                if (cv.own) FS.button(cv, 'more', mx, my, d, d, guard('more', openSettings), { r: d / 2, slop: 10 });
            }
            function glassChrome(cv, Q, a, P, now) {
                const A = Q.A, B = { font: F_BOLD, literal: true }, M = { font: F_MED, literal: true };
                // the capsule: cover, title, artist
                const s = 76, cx = A.x + 24, cy = A.y + 18, tw = Math.min(620, Math.max(cv.textWidth(LyricsLib.fold(cur.title), 28, B), cv.textWidth(LyricsLib.fold(cur.artist || ''), 22, M)));
                glassRect(cv, cx, cy, s + tw + 52, s + 16, (s + 16) / 2);
                // the small cover turns on a skip too (Dec 15: "every single time")
                const run = flipNow(now);
                if (run) { flipFace(cv, run.front ? slide.prev.a : a, cx + 8, cy + 8, s, run.front ? run.th : run.th - Math.PI, slide.dir, Math.max(0, run.th)); busy(now + 40); }
                coverDraw(cv, now, cx + 8, cy + 8, s, 12, a, P, run);
                cv.text(fit(cv, cur.title, 28, 620, B), cx + s + 26, cy + 44, 28, WHITE, B);
                cv.text(fit(cv, cur.artist || '', 22, 620, M), cx + s + 26, cy + 74, 22, G.withAlpha(WHITE, 0.66), M);
                moreButton(cv, A);
                // back, play / pause, forward: a glass pill beside the (...) button, top right
                if (controlsOn()) controls(cv, A.right - 24 - 64, A.y + 24 + 64 + 12, 64);
                // progress: a slim glass pill with the times
                const pos = Math.max(0, position(now) - offset()), dur = cur.duration || 0, pw = Math.min(760, A.w - 96), px = A.x + (A.w - pw) / 2, py = A.bottom - 50;
                glassRect(cv, px, py, pw, 36, 18);
                const bx = px + 76, bw = pw - 152;
                cv.roundRect(bx, py + 16, bw, 4, 2, G.withAlpha(WHITE, 0.25));
                if (dur) cv.roundRect(bx, py + 16, Math.max(4, Math.min(1, pos / dur) * bw), 4, 2, WHITE);
                cv.text(mmss(pos), px + 22, py + 24, 16, G.withAlpha(WHITE, 0.75), M);
                cv.text(dur ? '-' + mmss(dur - pos) : '', px + pw - 22, py + 24, 16, G.withAlpha(WHITE, 0.75), Object.assign({ align: 'right' }, M));
                // (no "Song just started" button any more, Dec 9: it popped up whenever the page came back from the parking
                // sensor view before the car's time did)
            }

            function geo(A) {
                const S = Math.round(Math.max(200, Math.min(480, (A.h - 150) * (COVER_SIZES[settings.get('cover_size')] || 1))));
                const half = A.x + Math.round(A.w * 0.46);
                const colH = S + 150, x0 = A.x + Math.round((half - A.x - S) / 2), y0 = A.y + Math.max(0, Math.round((A.h - colH) / 2));
                const LX = half + 20;
                return { A: A, S: S, x0: x0, y0: y0, LX: LX, LW: A.right - (controlsOn() ? 112 : 56) - LX };
            }

            /** The blurred artwork behind everything (or the song's colours), drifting slowly while it plays. */
            /**
             * Where the kit runs the screen, the HMI's own picture under it is one plain colour (the theme's bg); it
             * shows where the surface is see-through (a few px along the bottom). The back column itself gets the
             * backdrop drawn into it (bgEdge), so this is just the backdrop's darker lower tone, song by song.
             */
            const THEMES = require('./kit/themes');
            let hmiBgShown = null;
            function hmiBg(a, P) {
                const c = edgeColour(a, P);
                if (c === hmiBgShown) return;
                hmiBgShown = c;
                // what shows in the few px the page doesn't cover (along the bottom): the backdrop's darker lower tone
                const n = (i) => parseInt(c.slice(1 + i * 2, 3 + i * 2), 16);
                const bg = '#' + [0, 1, 2].map((i) => ('0' + Math.round(n(i) * 0.62).toString(16)).slice(-2)).join('');
                if (ctx.setTheme) ctx.setTheme(() => Object.assign({}, THEMES.theme(settings.get('theme')), { bg: bg }));
            }

            /** The backdrop's colour at its left edge (the blurred cover's left 8 %, dimmed as the glass dims it), as #rrggbb. */
            const edgeCache = { ver: -1, c: null };
            function edgeColour(a, P) {
                const hex = (r, g, b) => '#' + [r, g, b].map((v) => ('0' + Math.max(0, Math.min(255, Math.round(v))).toString(16)).slice(-2)).join('');
                if (!a || !a.blur) {
                    const t = String(P.top || '#202020'), b = String(P.bottom || '#101010'), n = (h, i) => parseInt(h.slice(1 + i * 2, 3 + i * 2), 16) || 0;
                    return hex((n(t, 0) + n(b, 0)) / 2 * 0.85, (n(t, 1) + n(b, 1)) / 2 * 0.85, (n(t, 2) + n(b, 2)) / 2 * 0.85);
                }
                if (edgeCache.ver === a.ver && edgeCache.c) return edgeCache.c;
                const bw = ART.BG_W, bh = ART.BG_H, cols = Math.max(2, Math.round(bw * 0.08));
                let r = 0, g = 0, b = 0, k = 0;
                for (let y = 0; y < bh; y++) for (let x = 0; x < cols; x++) { const i = (y * bw + x) * 4; r += a.blur[i]; g += a.blur[i + 1]; b += a.blur[i + 2]; k++; }
                edgeCache.ver = a.ver; edgeCache.c = hex(r / k * 0.82, g / k * 0.82, b / k * 0.82);
                return edgeCache.c;
            }

            const OVER = 160;          // logical px drawn past the page's top and bottom edges
            // the background's own clock: runs while the song plays, stands still while paused (no jump back)
            let flowT = 0, flowAt = 0;
            function flowClock(now) {
                const dt = flowAt ? Math.min(0.1, Math.max(0, (now - flowAt) / 1000)) : 0;
                // Settings > Background > Speed
                const k = ({ slow: 0.5, normal: 1, fast: 1.7, faster: 2.6 })[settings.get('bg_speed')] || 1;
                if (now !== flowAt) { if (cur && cur.playing) flowT += dt * k; flowAt = now; }
                return flowT;
            }
            /**
             * Settings > Background motion > Flow, as Apple Music: the blurred cover underneath, and the cover's
             * colours (artwork.js blobs: four soft round patches, the most different colours in it) swirling over it
             * on long orbits across the whole screen, each at its own speed, growing and shrinking a little. A blob
             * crosses the screen in about 10 s (~200 px/s at its fastest), so the colours visibly travel.
             */
            const BLOBS = [   // size (x screen height), orbit (x width, x height), speeds (1/s), phases
                { s: 1.9, ax: 0.36, ay: 0.32, wx: 0.31, wy: 0.43, px: 0, py: 1.1, alpha: 0.95 },
                { s: 1.7, ax: 0.40, ay: 0.36, wx: 0.23, wy: 0.37, px: 2.2, py: 0.3, alpha: 0.9 },
                { s: 1.5, ax: 0.33, ay: 0.40, wx: 0.37, wy: 0.27, px: 4.1, py: 2.6, alpha: 0.85 },
                { s: 1.35, ax: 0.42, ay: 0.30, wx: 0.27, wy: 0.33, px: 5.3, py: 4.4, alpha: 0.8 },
            ];
            function flow(cv, a, t, fullH) {
                // the base: the blurred cover, larger than the screen, drifting slowly the other way
                const base = (id, sc, ph) => {
                    const bw = W * sc, bh = (fullH + 2 * OVER) * sc;
                    cv.image(id, (W - bw) / 2 + Math.sin(t * 0.11 + ph) * 0.1 * W, (fullH - bh) / 2 + Math.cos(t * 0.09 + ph) * 0.1 * fullH, bw, bh);
                };
                base(ids(a).bg, 1.35, 0);
                cv.alpha(0.45); base(ids(a).bg2, 1.5, 2); cv.alpha(1);
                BLOBS.forEach((b, i) => {
                    if (i >= a.blobs.length) return;
                    const size = fullH * b.s * (1 + 0.14 * Math.sin(t * 0.21 + b.px * 1.7));
                    const cx = W / 2 + Math.sin(t * b.wx + b.px) * b.ax * W, cy = fullH / 2 + Math.sin(t * b.wy + b.py) * b.ay * fullH;
                    cv.alpha(b.alpha); cv.image(ids(a).blob + i, cx - size / 2, cy - size / 2, size, size);
                });
                cv.alpha(1);
            }
            function backdrop(cv, a, now, P, fullH, x0) {
                x0 = x0 || 0;      // < 0: the copy for BMW's back column (bgEdge), so its plain fills start there too
                if (a) {
                    // two blurred layers of the cover drifting past each other, slowly, as Apple Music's background flows
                    // Settings > Background motion: still (default), a gentle drift, or Flow (the cover's colours swirling, below)
                    const motion = settings.get('bg_motion') || 'still', d = motion === 'drift' ? flowClock(now) : 0;
                    if (motion === 'flow' && a.blobs && cv.pictures !== 'opaque') { flow(cv, a, flowClock(now), fullH); return dimming(cv, fullH, x0); }
                    // drift: each layer wanders ~14 % of the screen and breathes (zooms 6 % in and out) over 30-50 s, the
                    // two at different speeds, so the colours visibly flow (Nov 21: 7 % over ~1 min read as still)
                    const layer = (id, sc, fx, fy, ph) => {
                        const z = sc * (1 + 0.06 * Math.sin(d / (fx * 1.3) + ph));
                        const bw = W * z, bh = (fullH + 2 * OVER) * z;   // tall enough to cover past the page (full screen)
                        cv.image(id, (W - bw) / 2 + Math.sin(d / fx + ph) * 0.14 * W, (fullH - bh) / 2 + Math.cos(d / fy + ph) * 0.12 * fullH, bw, bh);
                    };
                    layer(ids(a).bg, 1.4, 5, 6.5, 0);
                    cv.alpha(0.55);
                    layer(ids(a).bg2, 1.6, 7.5, 4.5, 2);
                    cv.alpha(1);
                } else {
                    cv.gradientRect(x0, 0, W - x0, fullH, [[0, P.top], [1, P.bottom]]);
                    cv.fillRect(x0, -OVER, W - x0, OVER, P.top); cv.fillRect(x0, fullH, W - x0, OVER, P.bottom);
                    for (let r = 340; r > 20; r -= 16) cv.circle(300, 120, r, G.withAlpha(P.glow, 0.016));
                    for (let r = 300; r > 20; r -= 16) cv.circle(1300, fullH - 60, r, G.withAlpha(P.glow, 0.012));
                }
                dimming(cv, fullH, x0);
            }
            function dimming(cv, fullH, x0) {
                x0 = x0 || 0;
                // a little darker at the top and the bottom, as glass over the artwork
                cv.gradientRect(x0, 0, W - x0, fullH, [[0, G.withAlpha('#000000', 0.3)], [0.45, G.withAlpha('#000000', 0)], [1, G.withAlpha('#000000', 0.4)]]);
                // the screen reaches past the page at the top and bottom (full screen): the same dimming there, so those
                // rows match the page instead of showing the art undimmed
                cv.fillRect(x0, -OVER, W - x0, OVER, G.withAlpha('#000000', 0.3)); cv.fillRect(x0, fullH, W - x0, OVER, G.withAlpha('#000000', 0.4));
            }

            /* ---------- the next song, loaded ahead: its cover and lyrics are ready when it starts ---------- */
            let nextTrack = null, prevTrack = null;
            /**
             * A moment the page can take a little work without a visible hitch (Dec 18): no flip, no glide or fade running,
             * and the next lyric line more than 0.7 s away.
             */
            function quietNow() {
                const n = Date.now();
                if (!cur || flipNow(n) || n < busyUntil) return false;
                const lyr = lyricsNow();
                if (!lyr || lyr.state !== 'synced' || !lyr.lines || !lyr.lines.length) return true;
                const p = position(n) + LEAD_MS, i = LyricsLib.lineAt(lyr.lines, p), nx = lyr.lines[i + 1];
                return !nx || nx.t - p > 700;
            }
            // (Dec 18) the previous song too (prevItemMetadata): Previous within a song's first seconds goes to it
            const onPrev = guard('previous song', (v) => {
                const t = NP.trackIn('prevItemMetadata', v);
                if (!t || !t.title || (prevTrack && prevTrack.title === t.title && prevTrack.artist === t.artist)) return;
                prevTrack = { title: t.title, artist: t.artist, album: t.album };
                log.info('previous song: "' + t.title + '" by "' + t.artist + '"');
            });
            const onNext = guard('next song', (v) => {
                const t = NP.trackIn('nextItemMetadata', v);
                if (!t || !t.title || (nextTrack && nextTrack.title === t.title && nextTrack.artist === t.artist)) return;
                nextTrack = { title: t.title, artist: t.artist, album: t.album };
                log.info('next song: "' + t.title + '" by "' + t.artist + '"');
            });
            ['CarPlayMedia', 'ExternalDeviceBtA', 'ExternalDeviceBtB'].forEach((inst) => {
                try {
                    Promise.resolve(ctx.signals.watch('de.bmw.infotainment.entertainment.mediaplayer.MediaPlayer', inst, { nextItemMetadata: onNext, prevItemMetadata: onPrev }, log, { pollMs: 20000 }))
                        .catch((e) => log.warn('next song (' + inst + '): ' + e.message));
                } catch (e) { log.warn('next song (' + inst + '): ' + e.message); }
            });
            // every few seconds while a song plays: the next one's cover (when nothing else loads) and its lyrics
            // (Dec 18: at a quiet moment only, and then staged into a free picture set and sent ahead)
            setInterval(guard('prefetch', () => {
                if (idle || !cur || !quietNow()) return;
                // the next song first; then the previous one (most often the song just played: its pictures are still in a
                // set, held there; else looked up from the disk like the next)
                if (nextTrack && !(nextTrack.title === cur.title && nextTrack.artist === cur.artist)) { artwork.prefetch(nextTrack); lyrics.get(nextTrack); stage('next', nextTrack); }
                if (prevTrack && !(prevTrack.title === cur.title && prevTrack.artist === cur.artist)) { artwork.prefetch(prevTrack); lyrics.get(prevTrack); stage('prev', prevTrack); }
            }), 1500);

            /* ---------- back, play / pause, forward (Settings > Screen > Playback buttons) ---------- */
            // BMW's media player takes the same presses as the steering wheel's: MediaPlayer.sendButtonEvent on the
            // source that's playing (CarPlay's or a Bluetooth phone's), a PRESS then a RELEASE
            const mpProxies = {};
            async function mediaPress(btn) {
                const m = /MediaPlayer\/(\w+)/.exec((cur && cur.from) || ''), inst = m ? m[1] : 'CarPlayMedia';
                log.info('button ' + btn + ' pressed (' + inst + ')');
                try {
                    if (!mpProxies[inst]) mpProxies[inst] = await ctx.signals.proxy('de.bmw.infotainment.entertainment.mediaplayer.MediaPlayer', inst);
                    const p = mpProxies[inst];
                    // held 200 ms like a real key (Dec 2: PRESS and RELEASE 30 ms apart were answered OK, CarPlay did nothing)
                    const before = { title: cur && cur.title, at: Date.now() };
                    const r1 = await ctx.signals.call(p, 'sendButtonEvent', { button: btn, action: 'PRESS' }, 3000);
                    await new Promise((r) => setTimeout(r, 200));
                    await ctx.signals.call(p, 'sendButtonEvent', { button: btn, action: 'RELEASE' }, 3000);
                    log.info('button ' + btn + ' on ' + inst + ' -> ' + JSON.stringify(r1));
                    // did anything happen? (the song or the play state changing within 2 s)
                    setTimeout(() => {
                        const changed = (cur && cur.title) !== before.title || lastPlayChange > before.at;
                        log.info('button ' + btn + ': ' + (changed ? 'took effect' : 'no effect seen in 2 s'));
                    }, 2000);
                } catch (e) { log.warn('button ' + btn + ' on ' + inst + ': ' + (e && e.message || e)); delete mpProxies[inst]; }
            }
            const ctlPressed = {};
            const ctlLit = (k) => Date.now() - (ctlPressed[k] || 0) < 220;
            // off by default (Dec 4): the car answers OK to every press but CarPlay never acts on it (no play state or song change
            // followed any press); a new key, so the earlier 'on' doesn't carry over
            const controlsOn = () => settings.get('controls_v2') === true;
            // a solid triangle (anti-aliased by the renderer)
            const tri = (cv, p, col) => cv.quad([p[0], p[1], p[2], p[2]], col);
            // backward.fill / play.fill / pause.fill / forward.fill, as in Apple Music's player
            function glyph(cv, kind, cx, cy, sz, col) {
                if (kind === 'play') { tri(cv, [[cx - sz * 0.3, cy - sz * 0.42], [cx + sz * 0.44, cy], [cx - sz * 0.3, cy + sz * 0.42]], col); return; }
                if (kind === 'pause') { cv.roundRect(cx - sz * 0.3, cy - sz * 0.38, sz * 0.2, sz * 0.76, sz * 0.07, col); cv.roundRect(cx + sz * 0.1, cy - sz * 0.38, sz * 0.2, sz * 0.76, sz * 0.07, col); return; }
                const d = kind === 'next' ? 1 : -1, w = sz * 0.46, h = sz * 0.36;
                for (let k = 0; k < 2; k++) {
                    const tip = cx + d * (k === 0 ? w * 0.02 : w), base = tip - d * w;
                    tri(cv, [[base, cy - h], [tip, cy], [base, cy + h]], col);
                }
            }
            /**
             * back, play / pause, forward: one Liquid Glass capsule standing under the (...) button, as wide as it (the
             * knob moves (...), then the three, top to bottom, as they're page targets)
             */
            function controls(cv, x, top, d) {
                if (!cv.own) return;
                const h = d * 3, cx = x + d / 2;
                glassRect(cv, x, top, d, h, d / 2);
                const items = [['prev', 'ITEM_PREV'], [cur.playing ? 'pause' : 'play', cur.playing ? 'PAUSE' : 'PLAY'], ['next', 'ITEM_NEXT']];
                items.forEach((it, i) => {
                    const by = top + d * i + d / 2, sz = d * (i === 1 ? 0.5 : 0.44);
                    if (ctlLit(it[0])) cv.circle(cx, by, d * 0.42, G.withAlpha(WHITE, 0.18));
                    glyph(cv, it[0], cx, by, sz, WHITE);
                    FS.button(cv, 'media-' + it[0], x, top + d * i, d, d, guard('media', () => {
                        ctlPressed[it[0]] = Date.now(); busy(Date.now() + 300);
                        if (it[1] === 'PAUSE' || it[1] === 'PLAY') { cur.playing = it[1] === 'PLAY'; if (clk) { clk.pos = clockAt(Date.now()); clk.slew = null; clk.at = Date.now(); clk.playing = cur.playing; } }
                        mediaPress(it[1]);
                    }), { r: d / 2, slop: 4 });
                });
            }

            /**
             * One face of the flipping cover at its own angle ang (front 0..90 degrees, back -90..0): FLIP_STRIPS upright
             * strips, each placed and sized by perspective (the near side taller), darkened as it turns; no picture yet:
             * the still tile's colour. th (0..180): the whole turn, for the lift (the card a little smaller mid-turn).
             */
            function flipFace(cv, fa, x, y, s, ang, dir, th) {
                const cx = x + s / 2, cy = y + s / 2, co = Math.cos(ang), si = Math.sin(ang), L = 1 - FLIP_LIFT * Math.sin(th);
                if (co < 0.07) return;                          // (edge on: nothing worth drawing)
                const k = slotOf(fa), edge = (X) => { const d = -FLIP_PERSP * (2 * X / s) * si * dir, z = 1 / (1 + d); return { x: cx + X * co * z * L, z: z }; };
                for (let i = 0; i < FLIP_STRIPS; i++) {
                    const X0 = (i / FLIP_STRIPS - 0.5) * s, X1 = ((i + 1) / FLIP_STRIPS - 0.5) * s;
                    const a0 = edge(X0), a1 = edge(X1), zm = (a0.z + a1.z) / 2, h = s * L * zm;
                    const sx = Math.min(a0.x, a1.x), sw = Math.abs(a1.x - a0.x) + 0.7;     // (a hair of overlap: no seams)
                    if (fa && stripVer[k] !== -1) cv.image(stripId(k, i), sx, cy - h / 2, sw, h);
                    else if (fa) { if (i === 0) wholeFace(cv, fa, edge, s, cy, L); }      // (strips not cut yet: the picture whole)
                    else cv.fillRect(sx, cy - h / 2, sw, h, G.withAlpha(WHITE, 0.08));
                    const shade = 0.42 * Math.abs(si) * (0.75 + 0.25 * Math.max(0, 1 - zm));
                    if (shade > 0.01) cv.fillRect(sx, cy - h / 2, sw, h, G.withAlpha('#000000', shade));
                }
            }

            /** A flipping face drawn as one picture, between its two edges (its strips not cut yet). */
            function wholeFace(cv, fa, edge, s, cy, L) {
                const l = edge(-s / 2), r = edge(s / 2), h = s * L * (l.z + r.z) / 2;
                cv.image(ids(fa).art, Math.min(l.x, r.x), cy - h / 2, Math.abs(r.x - l.x), h);
            }

            function coverColumn(cv, Q, a, P, now) {
                const x = Q.x0, y = Q.y0, s = Q.S, r = Math.round(s * 0.04);
                // a soft shadow under the cover: while it flips, under the turning card's own outline (Dec 15, Aref: the
                // full-size shadow showed as a black square behind the flip), lighter as the card turns edge on
                const run = flipNow(now);
                {
                    let sx = x, sw = s, sh = s, sy = y, k0 = 1;
                    if (run) {
                        const ang = run.front ? run.th : run.th - Math.PI, co = Math.cos(ang), si = Math.sin(ang), L = 1 - FLIP_LIFT * Math.sin(Math.max(0, run.th));
                        const cx = x + s / 2, cy = y + s / 2, ed = (X) => { const z = 1 / (1 - FLIP_PERSP * (2 * X / s) * si * slide.dir); return { x: cx + X * co * z * L, z: z }; };
                        const l = ed(-s / 2), rr = ed(s / 2);
                        sx = Math.min(l.x, rr.x); sw = Math.abs(rr.x - l.x); sh = s * L * Math.min(l.z, rr.z); sy = cy - sh / 2; k0 = Math.max(0, co);
                    }
                    if (sw > 2 && k0 > 0.05) for (let k = 1; k <= 6; k++) cv.roundRect(sx - k * 3, sy + 8 + k, sw + k * 6, sh + k * 2, r + k * 3, G.withAlpha('#000000', 0.06 * k0));
                }
                if (run) {
                    // the flip (a skip): the front (the last cover) turns away, edge on at the middle, the back (this one) turns in
                    flipFace(cv, run.front ? slide.prev.a : a, x, y, s, run.front ? run.th : run.th - Math.PI, slide.dir, Math.max(0, run.th));
                    busy(now + 40);
                }
                coverDraw(cv, now, x, y, s, r, a, P, run);
                const B = { font: F_BOLD, literal: true }, M = { font: F_MED, literal: true };
                let ty = y + s + 46, size = 30;
                while (size > 22 && cv.textWidth(LyricsLib.fold(cur.title), size, B) > s) size -= 2;
                cv.text(fit(cv, cur.title, size, s, B), x, ty, size, WHITE, B);
                ty += 32;
                const by = [cur.artist, cur.album].filter(Boolean).join('  ·  ');
                cv.text(fit(cv, by, 22, s, M), x, ty, 22, G.withAlpha(WHITE, 0.62), M);
                // the progress line, and the times under it
                const py = ty + 28, pos = Math.max(0, position(now) - offset()), dur = cur.duration || 0;
                // Apple Music's: a rounded bar a little thicker than a line, the played part white, the times under its ends
                cv.roundRect(x, py, s, 7, 3.5, G.withAlpha(WHITE, 0.22));
                if (dur) cv.roundRect(x, py, Math.max(7, Math.min(1, pos / dur) * s), 7, 3.5, G.withAlpha(WHITE, 0.92));
                cv.text(mmss(pos), x, py + 30, 16, G.withAlpha(WHITE, 0.55), M);
                if (dur) cv.text('-' + mmss(dur - pos), x + s, py + 30, 16, G.withAlpha(WHITE, 0.55), Object.assign({ align: 'right' }, M));
                const state = !cur.playing ? 'In pausa' : !clk ? 'Tempo dal cambio di canzone' : '';
                if (state) cv.text(state, x + s / 2, py + 30, 16, G.withAlpha(WHITE, 0.55), Object.assign({ align: 'center' }, M));
            }

            /* the lyrics' layout for a song: each line wrapped, and where it sits (cached; textWidth isn't free) */
            let laid = null;          // { lines, w, blocks: [{ rows, top, h, gap }] }
            function layout(cv, lines, w) {
                const mode = settings.get('translation') || 'en';
                if (laid && laid.lines === lines && laid.w === w && laid.size === LYR.size && laid.mode === mode && laid.trv === translator.ver) return laid;
                const opt = { font: F_BOLD, literal: true }, sopt = { font: F_MED, literal: true }, blocks = [];
                const SUB = subSize();
                let y = 0;
                lines.forEach((l) => {
                    const rows = l.text ? wrap(cv, l.text, LYR.size, w, LYR.max, opt) : [];
                    let h = rows.length ? rows.length * LYR.lh : LYR.lh;
                    // under the line, as Apple Music: its pronunciation and / or its English (Settings > Translation)
                    const subs = [];
                    if (rows.length && (mode === 'ro' || mode === 'both') && l.ro) wrap(cv, l.ro, SUB.size, w, 2, sopt).forEach((r) => subs.push(r));
                    const nRo = subs.length;          // the pronunciation rows come first (they follow the singing)
                    if (rows.length && (mode === 'en' || mode === 'both') && l.tr) wrap(cv, l.tr, SUB.size, w, 3, sopt).forEach((r) => subs.push(r));
                    if (subs.length) h += SUB.pad + subs.length * SUB.lh;
                    blocks.push({ rows: rows, subs: subs, nRo: nRo, top: y, h: h, line: l });
                    y += h + LYR.gap;
                });
                laid = { lines: lines, w: w, blocks: blocks, size: LYR.size, mode: mode, trv: translator.ver };
                return laid;
            }
            /** The translation under a line: a little over half the lyrics' size, in the medium weight. */
            function subSize() { const size = Math.round(LYR.size * 0.56); return { size: size, lh: Math.round(size * 1.3), pad: Math.round(LYR.size * 0.22) }; }
            function drawSubs(cv, b, x, y, a, blur) {
                if (!b.subs || !b.subs.length) return;
                const S = subSize(), o = { font: F_MED, literal: true }, y0 = y + b.rows.length * LYR.lh + S.pad;
                // just arrived (live translation): it fades in
                if (b.line && b.line.trAt) { const k = easeOut((Date.now() - b.line.trAt) / SUB_IN_MS); a *= k; if (k < 1) busy(Date.now() + 50); }
                // the line being sung: its pronunciation lights left to right with the singing (the line itself may go right
                // to left); the English under it stays as it is
                const live = wordFrac.line && wordFrac.line === b.line && settings.get('word_highlight') !== false;
                const roW = live ? b.subs.slice(0, b.nRo || 0).map((r) => cv.textWidth(r, S.size, o)) : [];
                let left = live ? wordFrac.f * roW.reduce((q, v) => q + v, 0) : 0;
                // same number of words as the line (most songs): word for word, so it moves with the singing
                // (Dec 2, Aref: by the share of the Arabic line's letters it sped up and stalled)
                if (live && wordFrac.n) {
                    const ck = b.line.k + '|' + S.size;
                    if (!b.roLay || b.roLay.key !== ck) {
                        const sp = cv.textWidth(' ', S.size, o), list = [];
                        let acc = 0;
                        b.subs.slice(0, b.nRo || 0).forEach((r, row) => {
                            let x = 0;
                            r.split(' ').filter(Boolean).forEach((w) => { const ww = cv.textWidth(w, S.size, o); list.push([acc + x, ww]); x += ww + sp; });
                            acc += roW[row];
                        });
                        b.roLay = { key: ck, list: list };
                    }
                    const L2 = b.roLay.list;
                    if (L2.length === wordFrac.n) left = wordFrac.k < 0 ? 0 : L2[wordFrac.k][0] + L2[wordFrac.k][1] * wordFrac.fk;
                }
                b.subs.forEach((r, k) => {
                    const by = y0 + k * S.lh + Math.round(S.size * 0.8);
                    if (live && k < (b.nRo || 0)) {
                        // (letter by letter too: the clip-based sweep showed nothing on the car)
                        letters(cv, r, x, by, S.size, o, Math.max(0, Math.min(1, left / Math.max(1, roW[k]))), a * 0.72 * WORD_DIM, a * 0.72 * (1 - WORD_DIM));
                        left -= roW[k];
                        return;
                    }
                    cv.alpha(a * 0.72); cv.text(r, x, by, S.size, WHITE, o); cv.alpha(1);
                });
            }
            let glide = { i: -2, from: 0, to: 0, at: 0, prev: -1 };    // the scroll to line i
            function drawSynced(cv, Q, lines, now) {
                const L = layout(cv, lines, Q.LW), B = L.blocks, p = position(now) + LEAD_MS, i = LyricsLib.lineAt(lines, p);
                const target = B[Math.max(0, i)].top;
                if (i !== glide.i) {
                    const shown = glide.i === -2 ? target : scrollOf(glide, 0, now);
                    glide = { i: i, from: shown, to: target, at: now, fat: now, prev: glide.i };
                    busy(now + GLIDE_MS + 6 * STAGGER_MS + FADE_MS);
                } else if (target !== glide.to) {
                    // the same line, laid out again (a translation arrived, a size changed): glide there, no jump
                    glide = { i: i, from: scrollOf(glide, 0, now), to: target, at: now, fat: glide.fat, prev: glide.prev };
                    busy(now + GLIDE_MS + 6 * STAGGER_MS);
                }
                const top = Q.top || Q.A.y, bottom = Q.bottom || Q.A.bottom, anchor = top + Math.round((bottom - top) * (Q.glass ? 0.22 : 0.3));
                const fadeIn = easeOut((now - (glide.fat || glide.at)) / FADE_MS);
                cv.clip(Q.LX - 20, top, W - (Q.LX - 20), bottom - top);
                sweepClip = [Q.LX - 20, top, W - (Q.LX - 20), bottom - top];
                const first = Math.max(0, i - 3);
                for (let j = first; j < B.length; j++) {
                    const b = B[j], y = anchor + b.top - scrollOf(glide, Math.max(0, j - i), now);
                    if (y > bottom + 20) break;
                    if (y + b.h < top - 20) continue;
                    // the line being sung lights up as the one before goes back to the rest
                    const rest = j < i ? PAST_A : NEXT_A;
                    let a = rest, blur = Math.min(BLUR_MAX, Math.abs(j - Math.max(0, i)) * BLUR_PX);
                    if (j === i) { a = rest + (1 - rest) * fadeIn; blur *= 1 - fadeIn; } else if (j === glide.prev && glide.prev >= 0) { a = 1 - (1 - PAST_A) * fadeIn; blur = Math.min(BLUR_MAX, BLUR_PX) * fadeIn; }
                    if (j === i && i >= 0) blur = 0;
                    const edge = Math.min(1, (y + b.h - top) / 90, (bottom - y) / 140);
                    a *= Math.max(0, edge);
                    if (a <= 0.01) continue;
                    if (!b.rows.length) { dots(cv, Q.LX, y, j === i ? 1 : a, lines, j, p); continue; }
                    drawSubs(cv, b, Q.LX, y, a, blur);
                    if (j === i && i >= 0 && settings.get('word_highlight') !== false) { sungWords(cv, b, lines, i, p - LEAD_MS, Q.LX, y, a, [Q.LX - 20, top, W - (Q.LX - 20), bottom - top]); continue; }
                    b.rows.forEach((row, k) => soft(cv, row, Q.LX, y + k * LYR.lh + Math.round(LYR.size * 0.8), LYR.size, a, blur));
                }
                cv.noclip();
            }
            /**
             * Apple Music's word-by-word light on the line being sung: words sung so far full white, the rest dimmed, the
             * word being sung lit left to right. LRCLIB times lines, not words, so each word's moment is estimated from the
             * line's start and its length (about 13 letters a second, ending before the next line starts).
             */
            // Apple Music's word light, from a frame-by-frame look at its lyrics (Nov 30): the unsung letters at about half
            // white, the sung ones full white, and between them a smooth gradient about a letter wide, no steps
            const WORD_DIM = 0.5, CHAR_MS = 75, LINE_MIN_MS = 500, FEATHER = 20;
            let wordFrac = { line: null, f: 0 };    // how far through the line being sung (0-1), for its pronunciation line
            let sweepClip = null;                    // the lyrics' clip (drawSynced), put back after each sweep slice
            /**
             * text lit from one side up to edge px (rtl: from the right), with a smooth gradient FEATHER slices wide
             * (smoothstep), over the same text already drawn dim; clip: the lyrics' own clip to restore.
             */
            /**
             * A string lit letter by letter as the singing goes through it (f: 0-1 of the way), each letter from `base` to
             * base + lit alpha over a soft edge ~2.5 letters wide. No clip: the car's renderer ignores clipping (Dec 2: words
             * stayed grey, then turned white all at once). Arabic: its shaped letters (presentation forms, joined as in the
             * word) drawn one by one in the order they're read, right to left (Dec 6, Aref: Arabic only lit when done).
             */
            const letterPos = new Map();
            function letters(cv, str, x, by, size, o, f, base, lit) {
                const key = size + '|' + str;
                let L = letterPos.get(key);
                if (!L) {
                    const rtl = RTL.test(str), vis = Array.from(rtl ? arabic.visual(str) : str);
                    let acc = '';
                    L = { rtl: rtl, ch: vis.map((ch) => { const cx = cv.textWidth(acc, size, o); acc += ch; return [ch, cx]; }) };
                    if (letterPos.size > 400) letterPos.clear();
                    letterPos.set(key, L);
                }
                const n = L.ch.length, G = 2.5, pos = f * (n + G - 1);
                L.ch.forEach(([ch, cx], j) => {
                    const r = L.rtl ? n - 1 - j : j;                       // its place in reading order
                    const t = Math.max(0, Math.min(1, (pos - r) / G)), e = t * t * (3 - 2 * t);
                    cv.alpha(base + lit * e); cv.text(ch, x + cx, by, size, WHITE, o);
                });
                cv.alpha(1);
            }
            function sweep(cv, str, x, by, size, o, width, edge, lit, rtl, clip) {
                const F = Math.max(12, Math.round(size * 0.6)), solid = Math.max(0, edge - F / 2);
                const restore = () => { cv.noclip(); if (clip) cv.clip(clip[0], clip[1], clip[2], clip[3]); };
                // slices meet on whole pixels (no overlap, no gap): overlapping slices drew faint bright seams
                const edge2 = (from) => Math.round(rtl ? x + width - from : x + from);
                const band = (f0, f1, al) => {
                    const p0 = edge2(f0), p1 = edge2(f1), lo = Math.min(p0, p1), w = Math.abs(p1 - p0);
                    if (w < 1 || al <= 0) return;
                    cv.clip(lo, by - size, w, size * 1.5); cv.alpha(al); cv.text(str, x, by, size, WHITE, o); cv.alpha(1); restore();
                };
                if (solid > 0) band(0, solid, lit);
                for (let q = 0; q < FEATHER; q++) {
                    const s0 = solid + q * F / FEATHER;
                    if (s0 >= width) break;
                    const u = (q + 0.5) / FEATHER;
                    band(s0, Math.min(width + 1, s0 + F / FEATHER), lit * (1 - u * u * (3 - 2 * u)));
                }
            }
            const RTL = /[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFF]/;
            let wordLay = { key: null, rows: null };
            let edgeSm = { line: null, v: 0, t: 0 };
            const EDGE_TAU = 45;
            /** when a line's last word ends: at least its letters' time, up to 3/4 of the gap to the next line (held) */
            function lineSpan(chars, gap) { const c = chars * CHAR_MS; return Math.max(Math.min(c, gap - 250), Math.min(gap * 0.75, gap - 250, c * 2.5)); }
            function holdEnd(start, letters, next) {
                const est = letters * CHAR_MS + 250;
                return Math.max(start + est, Math.min(next - 150, start + Math.max(est, (next - start) * 0.75)));
            }
            function sungWords(cv, b, lines, i, p, x0, y, a, clip) {
                const o = { font: F_BOLD, literal: true }, size = LYR.size;
                const key = i + '|' + size + '|' + b.rows.join('/');
                if (wordLay.key !== key) {
                    // each word's x and its letters' place in the line (measured once per line)
                    let c = 0;
                    const sp = cv.textWidth(' ', size, o);
                    wordLay = { key: key, chars: 0, rows: b.rows.map((row) => {
                        // a right-to-left row (Arabic, Hebrew): its first word at the right end, as the whole row is drawn,
                        // and each word lights from its right edge (it was laid out left to right: the line read backwards)
                        const rtl = RTL.test(row);
                        let x = 0;
                        const ws = row.split(' ').filter(Boolean).map((w) => {
                            const ww = cv.textWidth(w, size, o), out = { w: w, x: x, width: ww, c0: c, c1: c + w.length, rtl: rtl };
                            x += ww + sp; c += w.length + 1;
                            return out;
                        });
                        const rowW = Math.max(0, x - sp);
                        if (rtl) ws.forEach((wd) => { wd.x = rowW - wd.x - wd.width; });
                        return ws;
                    }) };
                    wordLay.chars = c;
                }
                const t0 = lines[i].t, next = lines[i + 1] ? lines[i + 1].t : t0 + 8000;
                // no word times: the words before the last at about 75 ms a letter, the last one held like a sung note
                // (Dec 2, Aref: Beanie's "So cold, for you": "you" is held for seconds, it lit in one)
                let done = 0;
                {
                    const flat0 = [].concat.apply([], wordLay.rows), last = flat0[flat0.length - 1];
                    if (last) {
                        // the line sung over most of its time (Dec 2: 75 ms a letter ran far ahead in slow songs), at least
                        // 75 ms a letter and at most 2.5x that (a long gap is often a break, not singing)
                        const S = lineSpan(wordLay.chars, next - t0);
                        const tPre = t0 + S * last.c0 / Math.max(1, wordLay.chars);
                        const endL = Math.max(t0 + S, holdEnd(tPre, last.w.length, next));
                        done = p < tPre ? Math.max(0, (p - t0) / Math.max(1, tPre - t0)) * last.c0
                            : last.c0 + Math.max(0, Math.min(1, (p - tPre) / Math.max(60, endL - tPre))) * (last.c1 - last.c0);
                    }
                }
                const wt = lines[i].w;
                if (wt) {
                    // real word times (forced alignment): the word being sung lights across its own length
                    const flat = [].concat.apply([], wordLay.rows);
                    if (flat.length === wt.length) {
                        let k = -1;
                        while (k + 1 < wt.length && wt[k + 1] <= p) k++;
                        if (k < 0) done = 0;
                        else {
                            // the line's last word: singers hold it (Dec 2, Aref: it lit to the end while she was still
                            // singing), so it lasts at least its letters' time and up to 3/4 of the gap to the next line
                            let end = k + 1 < wt.length ? wt[k + 1] : holdEnd(wt[k], flat[k].w.length, next);
                            // when the homelab heard the word end (wordEnds, Dec 2): that, so a held note lights as long
                            // as it's held and a short word doesn't drag into the pause after it
                            const we = lines[i].we, he = we && we[k];
                            // (the line's last word: only longer, never shorter: Whisper caps a word at ~1 s at a line's end)
                            if (typeof he === 'number' && he > wt[k] + 60) end = k + 1 < wt.length ? Math.min(he, wt[k + 1]) : Math.max(end, Math.min(he, next - 100));
                            const f = Math.max(0, Math.min(1, (p - wt[k]) / Math.max(60, end - wt[k])));
                            done = flat[k].c0 + f * (flat[k].c1 - flat[k].c0);
                        }
                    }
                }
                // the light follows that point smoothly (time constant EDGE_TAU): word times a few tens of ms apart in fast
                // rap moved it in jerks; a new line, or the singing going back, jumps
                {
                    const tn = Date.now();
                    if (edgeSm.line !== lines[i] || done < edgeSm.v - 0.5 || tn - edgeSm.t > 250) edgeSm = { line: lines[i], v: done, t: tn };
                    else { edgeSm.v += (done - edgeSm.v) * (1 - Math.exp(-(tn - edgeSm.t) / EDGE_TAU)); edgeSm.t = tn; done = edgeSm.v; }
                }
                // the word being sung and how far through it (the pronunciation line follows the same word)
                const flatW = [].concat.apply([], wordLay.rows);
                let wk = -1;
                while (wk + 1 < flatW.length && flatW[wk + 1].c0 <= done) wk++;
                const wf = wk < 0 ? 0 : Math.max(0, Math.min(1, (done - flatW[wk].c0) / Math.max(1, flatW[wk].c1 - flatW[wk].c0)));
                // a word is lighting: 60 frames a second, so it moves smoothly (30 looked steppy)
                // a word is lighting: WORD_MS frames (40 a second; Dec 9: 60 for the whole song cost ~a quarter of a core on a
                // head unit 86 % busy; 30 looked steppy, Dec 2). Glides and crossfades keep 60 (busy)
                if (done > 0 && done < wordLay.chars - 1) wordUntil = Math.max(wordUntil, Date.now() + 120);
                wordFrac = { line: lines[i], f: Math.max(0, Math.min(1, done / Math.max(1, wordLay.chars))), n: flatW.length, k: wk, fk: wf };
                wordLay.rows.forEach((row, k) => {
                    const by = y + k * LYR.lh + Math.round(size * 0.8);
                    row.forEach((wd) => {
                        const f = Math.max(0, Math.min(1, (done - wd.c0) / Math.max(1, wd.c1 - wd.c0)));
                        if (f >= 1) { cv.alpha(a); cv.text(wd.w, x0 + wd.x, by, size, WHITE, o); cv.alpha(1); return; }
                        if (f <= 0) { cv.alpha(a * WORD_DIM); cv.text(wd.w, x0 + wd.x, by, size, WHITE, o); cv.alpha(1); return; }
                        if (wd.rtl) { letters(cv, wd.w, x0 + wd.x, by, size, o, f, a * WORD_DIM, a * (1 - WORD_DIM)); return; }
                        // letter by letter (Dec 2: the word stayed grey until it was done, then jumped to white): each letter
                        // goes from grey to white as the singing reaches it, the one being sung partway, no clip needed
                        if (!wd.cx) { let acc = ''; wd.cx = Array.from(wd.w).map((ch) => { const x = cv.textWidth(acc, size, o); acc += ch; return [ch, x]; }); }
                        // a soft edge about 2.5 letters wide (Dec 2: one letter wide read as steps)
                        const n = wd.cx.length, G = 2.5, pos = f * (n + G - 1);
                        wd.cx.forEach(([ch, cx], j) => {
                            const lit = Math.max(0, Math.min(1, (pos - j) / G)), e = lit * lit * (3 - 2 * lit);
                            cv.alpha(a * (WORD_DIM + (1 - WORD_DIM) * e)); cv.text(ch, x0 + wd.x + cx, by, size, WHITE, o);
                        });
                        cv.alpha(1);
                    });
                });
            }
            /**
             * Text at brightness a, blurred by radius r. The kit draws no blur, so the line is drawn several times,
             * once in place and in rings around it, each faint, adding up to a soft-edged line of brightness a:
             * one ring of 6 for a light blur, rings of 8 and 4 (13 copies in all) for a heavier one.
             */
            const ring = (n, k, ph) => { const out = []; for (let q = 0; q < n; q++) out.push([Math.cos(ph + q * 2 * Math.PI / n) * k, Math.sin(ph + q * 2 * Math.PI / n) * k]); return out; };
            const LIGHT = [[0, 0]].concat(ring(6, 1, 0)), HEAVY = [[0, 0]].concat(ring(8, 1, 0), ring(4, 0.5, Math.PI / 4));
            function soft(cv, s, x, y, size, a, r) {
                const o = { font: F_BOLD, literal: true };
                if (r < 0.35) { cv.alpha(a); cv.text(s, x, y, size, WHITE, o); cv.alpha(1); return; }
                const taps = r < 1.6 ? LIGHT : HEAVY;
                cv.alpha(1 - Math.pow(1 - a, 1 / taps.length));
                taps.forEach((d) => cv.text(s, x + d[0] * r, y + d[1] * r, size, WHITE, o));
                cv.alpha(1);
            }
            /** The scroll (px) of a line `lag` lines below the one being sung: each starts its glide a little later. */
            function scrollOf(g, lag, now) {
                return g.from + (g.to - g.from) * easeOut((now - g.at - Math.min(lag, 6) * STAGGER_MS) / GLIDE_MS);
            }
            /** An instrumental break: three dots that fill up as the next line comes closer. */
            function dots(cv, x, y, a, lines, j, p) {
                const t0 = lines[j].t, t1 = j + 1 < lines.length ? lines[j + 1].t : t0 + 4000, f = Math.max(0, Math.min(1, (p - t0) / Math.max(1, t1 - t0)));
                for (let k = 0; k < 3; k++) {
                    const fk = Math.max(0, Math.min(1, f * 3 - k));
                    cv.circle(x + 12 + k * 34, y + LYR.lh / 2, 10 + fk * 2, G.withAlpha(WHITE, a * (0.35 + 0.65 * fk)));
                }
            }
            function drawPlain(cv, Q, text) {
                cv.text('Testo (non sincronizzato con la canzone)', Q.LX, (Q.top || Q.A.y) + 34, 18, G.withAlpha(WHITE, 0.6), { font: F_MED, literal: true });
                let y = Q.A.y + 80;
                text.filter(Boolean).some((s, k) => {
                    const rows = wrap(cv, s, 32, Q.LW, 2, { font: F_BOLD, literal: true });
                    if (y + rows.length * 42 > Q.A.bottom) return true;
                    rows.forEach((r) => { cv.text(r, Q.LX, y, 32, G.withAlpha(WHITE, k ? 0.6 : 1), { font: F_BOLD, literal: true }); y += 42; });
                    y += 12;
                    return false;
                });
            }
            function message(cv, Q, a, b) {
                const y = Q.A.y + Math.round(Q.A.h * 0.42);
                cv.text(fit(cv, a, 40, Q.LW, { font: F_BOLD }), Q.LX, y, 40, WHITE, { font: F_BOLD, literal: true });
                if (b) wrap(cv, b, 22, Q.LW, 2, { font: F_MED }).forEach((r, k) => cv.text(r, Q.LX, y + 46 + k * 30, 22, G.withAlpha(WHITE, 0.62), { font: F_MED, literal: true }));
            }

            const fg = { n: 0, sum: 0, late: 0, bad: 0, max: 0, at: Date.now() };
            let holdKey = null, holdFrom = 0;
            ctx.loop('MAIN', 2, guard('main', async () => {
                if (probe) { await drawProbe(); return; }
                // a new song: hold the last frame (nothing drawn: the screen keeps it) until its cover is ready, at most
                // SWAP_HOLD_MS, so everything changes in one crossfade; checked every frame meanwhile
                if (cur && cur.key !== holdKey) { holdKey = cur.key; holdFrom = Date.now(); busy(holdFrom + SWAP_HOLD_MS + 50); }
                // (not while a cover is flipping: a skip mid-flip must not freeze it; its back face is the tile till then)
                if (cur && lastDrawAt && Date.now() - holdFrom < SWAP_HOLD_MS && !flipNow(Date.now())) {
                    const artWait = !artFor() && artState !== 'error' && artState !== 'missing', lyrWait = lyricsNow().state === 'loading';
                    if (artWait || lyrWait) return;
                }
                // one clock for the frame in FRAME_MS steps: a frame like the last one isn't sent again
                const now = Math.floor(Date.now() / FRAME_MS) * FRAME_MS;
                // the pace: 60 frames a second while something moves fast (a line gliding, a fade), else 30
                const t = Date.now(), fadingIn = ctx.display && ctx.display.fadeLevel && ctx.display.fadeLevel() < 1;
                const quick = t < busyUntil || fadingIn || (toast && t < toast.until + 50 && (t - toast.at < 300 || toast.until - t < 350));
                const pace = quick ? 0 : t < wordUntil ? WORD_MS : SLOW_MS;
                if (pace && t - lastDrawAt < pace - 4) return;
                // smoothness while something moves (the word light, a glide): gaps between drawn frames, once a minute
                // (Dec 6: the light "sometimes skips"; the kit's 10 s averages hide single late frames)
                if ((quick || t < wordUntil) && lastDrawAt && t - lastDrawAt < 2000) {
                    // late: over 1.5 frames of this pace (60 a second: 25 ms; the word light's 40: 37 ms)
                    const g = t - lastDrawAt, lateAt = (pace || FRAME_MS) * 1.5; fg.n++; fg.sum += g; if (g > lateAt) fg.late++; if (g > lateAt * 2) fg.bad++; if (g > fg.max) fg.max = g;
                }
                if (t - fg.at > 60000) {
                    if (fg.n) log.info('frames: ' + fg.n + ' while moving, ' + (fg.sum / fg.n).toFixed(1) + ' ms apart on average, ' + fg.late + ' over 25 ms, ' + fg.bad + ' over 50 ms, longest ' + fg.max + ' ms');
                    fg.n = 0; fg.sum = 0; fg.late = 0; fg.bad = 0; fg.max = 0; fg.at = t;
                }
                // a stalled frame mid-flip (the car busy): the turn pauses through it instead of skipping ahead (Dec 15: a
                // stall as long as the flip showed no flip at all)
                if (slide && lastDrawAt && lastDrawAt < slide.at + slide.ms && t - lastDrawAt > 80) { slide.at += t - lastDrawAt - 33; flipEnd = slide.at + slide.ms + 100; busy(slide.at + slide.ms); }
                lastDrawAt = t;
                const cv = ctx.canvas(W, H), A0 = FS.area(cv), fullH = H + (cv.extra || 0);
                if (!!A0.own !== ownNow) {
                    ownNow = !!A0.own;
                    // back to full screen (after Settings, a pop-up, a renderer reconnect): BMW's bar hidden again
                    if (ownNow && ctx.display && ctx.display._hmiBar) { ctx.display.hmiBarHidden = null; try { ctx.display._hmiBar(); } catch (e) { /* older kit */ } }
                    else if (!ownNow) { shownKey = ''; showButtons(true); }
                }
                // in the HMI's own frame BMW draws its side-panel tab (<) over the left edge: content starts right of
                // it, and the edge is shaded so the tab sits on a band of its own (Nov 18 photo)
                const SIDE = A0.own ? 0 : 72, A = Object.assign({}, A0, { x: A0.x + SIDE, w: A0.w - SIDE });
                // BMW's back column (the left 84 screen px, under its < tab) shows the HMI's own copy of this picture, drawn
                // without the blur and the dimming, so it came out lighter than the page (Nov 20 photo). Opaque fills draw
                // the same in both: the column gets the backdrop's own left-edge colour, solid, blending into the page
                const sideBand = (a, P) => {
                    if (!SIDE) return;
                    const c = edgeColour(a, P), w = 84, fade = 90;
                    cv.fillRect(0, 0, w, fullH, c);
                    for (let i = 0; i < fade; i += 3) cv.fillRect(w + i, 0, 3, fullH, G.withAlpha(c, 1 - (i + 1.5) / fade));
                };
                if (cv.chrome) G.frame(cv, ctx.theme(), settings.get('probe_tab') ? ['Lyrics', 'Probe'] : [], 0, []);   // no tabs: the ⋯ button opens Settings
                if (!cur) follow();
                if (!cur) {
                    // no song yet: a neutral dark page (the app's name made a yellow-green one, seen as a flash on opening)
                    const P = NO_SONG;
                    setBack(null, P, now); backdropX(cv, now, fullH); if (cv.bgEdge) cv.bgEdge(() => backdropX(cv, now, fullH, -300)); sideBand(null, P); hmiBg(null, P);
                    const cy = A.y + A.h / 2;
                    cv.text('Fai partire una canzone dal telefono', A.x + A.w / 2, cy - 6, 40, WHITE, { font: F_BOLD, align: 'center', literal: true });
                    cv.text('Apple Music con CarPlay, o qualsiasi app via Bluetooth. Il testo compare qui.', A.x + A.w / 2, cy + 40, 22, G.withAlpha(WHITE, 0.62), { align: 'center', font: F_MED, literal: true });
                } else {
                    LYR.size = LYR_SIZES[settings.get('lyrics_size')] || 50; LYR.lh = Math.round(LYR.size * 1.2); LYR.gap = Math.round(LYR.size * 0.48);
                    const P = nameColours(cur.title + cur.artist), a = artFor(), Q = sideOn() ? geo(A) : geoGlass(A);
                    // a new song's cover still loading: the last blurred background stays (up to 4 s) and crossfades straight to the
                    // new one, instead of a flash of the song's own colours in between
                    // (0.16.x let go after 4 s and showed the song's own colours: with slow covers that was the "green screen")
                    // (back on screen after a while: no turn for songs that changed off screen)
                    if (cur.flipId !== flipSeen) { if (flipSeen !== null && cov.key && now - covSeenAt < 3000) startFlip(now); flipSeen = cur.flipId; }
                    if (a || !back.a || artState !== 'loading') setBack(a, P, now);
                    backdropX(cv, now, fullH); if (cv.bgEdge) cv.bgEdge(() => backdropX(cv, now, fullH, -300)); sideBand(a, P); hmiBg(a, P);
                    if (Q.glass) glassChrome(cv, Q, a, P, now); else { coverColumn(cv, Q, a, P, now); moreButton(cv, A); if (controlsOn()) controls(cv, A.right - 24 - 64, A.y + 24 + 64 + 12, 64); }
                    const lyr = lyricsNow();
                    if (settings.get('translation') !== 'off') translator.want(cur, lyr, net.online());
                    words.want(cur, lyr, net.online());
                    // new lyrics (or a message in their place): they fade in
                    // the first moments of a song while its lyrics load: nothing (they fade in once, when they come), not a
                    // "Finding the lyrics" that flashes for half a second on every skip (Dec 6)
                    const quiet = lyr.state === 'loading' && now - (cur.since || 0) < LOADING_QUIET_MS;
                    const lk = quiet ? lyrShown : lyr.state === 'loading' || lyr.state === 'none' ? lyr.state + '|' + cur.title + '|' + cur.artist : lyr;   // (a new 'loading' object each frame)
                    if (lk !== lyrShown) { lyrShown = lk; lyrAt = now; busy(now + LYR_IN_MS); glide = { i: -2, from: 0, to: 0, at: 0, prev: -1 }; }   // new lyrics: no glide from the last song's place
                    const lb = cv.fade(); cv.fade(lb * easeOut((now - lyrAt) / LYR_IN_MS));
                    if (lyr.state === 'synced' && lyr.lines.length) drawSynced(cv, Q, lyr.lines, now);
                    else if (lyr.state === 'plain') drawPlain(cv, Q, lyr.text);
                    else if (lyr.state === 'loading') { if (!quiet) message(cv, Q, 'Cerco il testo...', ''); }
                    else if (lyr.state === 'instrumental') message(cv, Q, 'Strumentale', 'Niente da cantare.');
                    else if (lyr.state === 'error') message(cv, Q, 'Non riesco a scaricare il testo', net.online() ? 'Riprovo tra poco.' : 'L\'auto è offline: attiva il Wi-Fi nelle impostazioni dello Store, o collegati all\'hotspot del telefono.');
                    else if (lyr.state === 'undrawable') message(cv, Q, 'Testo in un alfabeto che l\'app non sa ancora disegnare', '');
                    else message(cv, Q, 'Nessun testo per questa canzone', 'LRCLIB non ha ancora il testo per questo titolo e artista.');
                    cv.fade(lb);
                }
                if (toast && Date.now() < toast.until) {
                    // fades in, and out at the end
                    const tb = cv.fade(), tn = Date.now();
                    cv.fade(tb * Math.min(easeOut((tn - toast.at) / 250), easeOut((toast.until - tn) / 300)));
                    const TO = { font: F_MED, literal: true }, s = fit(cv, toast.text, 22, 1000, TO), w = cv.textWidth(s, 22, TO) + 64, ty = A.bottom - 64;
                    cv.roundRect((W - w) / 2, ty, w, 50, 25, '#000000c0');
                    cv.strokeRoundRect((W - w) / 2, ty, w, 50, 25, 1, G.withAlpha(WHITE, 0.25));
                    cv.text(s, W / 2, ty + 32, 22, WHITE, Object.assign({ align: 'center' }, TO));
                    cv.fade(tb);
                }
                if (vol.show && Date.now() < vol.show.until + 300) drawVolume(cv, A, vol.show);
                // the next song's staged pictures, one a frame at a quiet moment: drawn once at 1 px off the page, which
                // is what makes the renderer take it (it uploads a picture the first time a frame draws it)
                { const st = stages.next && stages.next.send.length ? stages.next : stages.prev && stages.prev.send.length ? stages.prev : null;
                  if (st && quietNow()) cv.image(st.send.shift(), -8, -8, 1, 1); }
                const tSend = Date.now();
                await ui.image('MAIN_GFX', cv);
                // the frame a new cover first shows in: its pictures (cover, backdrops) go to the renderer with it
                if (newCover) { newCover = false; log.info('artwork timing: first frame with the new cover ' + (Date.now() - t) + ' ms (drawing ' + (tSend - t) + ', sending ' + (Date.now() - tSend) + ')'); }
            }));
            /** The volume pill: top centre, glass like the page's, a speaker, the level as a bar and its number. */
            function drawVolume(cv, A, v) {
                const t = Date.now(), b = cv.fade();
                cv.fade(b * Math.min(easeOut((t - v.at) / 200), easeOut((v.until + 300 - t) / 300)));
                const w = 380, h = 58, x = Math.round(A.x + (A.w - w) / 2), y = A.y + 20, M = { font: F_MED, literal: true };
                glassRect(cv, x, y, w, h, h / 2);
                // the speaker: a small box and its cone
                cv.roundRect(x + 26, y + 23, 8, 12, 2, WHITE);
                cv.quad([[x + 32, y + 23], [x + 42, y + 15], [x + 42, y + 43], [x + 32, y + 35]], WHITE);
                const bx = x + 60, bw = w - 60 - 66, by = y + h / 2 - 4, f = Math.max(0, Math.min(1, v.n / VOL_MAX));
                cv.roundRect(bx, by, bw, 8, 4, G.withAlpha(WHITE, 0.25));
                if (f > 0) cv.roundRect(bx, by, Math.max(8, bw * f), 8, 4, WHITE);
                cv.text(String(v.n), x + w - 26, y + 38, 24, WHITE, Object.assign({ align: 'right' }, M));
                cv.fade(b);
            }

            /* ---------- home-screen widget: the song and the line playing ---------- */
            HW.start(ctx, () => {
                if (!cur) return { label: 'Testi', value: 'Nessuna musica', sub: 'Fai partire una canzone dal telefono', small: ['Testi', 'Nessuna musica'] };
                const lyr = lyricsNow();
                let line = '';
                if (lyr.state === 'synced') { const i = LyricsLib.lineAt(lyr.lines, position() + LEAD_MS); line = i >= 0 ? lyr.lines[i].text : ''; }
                return { label: 'In riproduzione', value: cur.title, sub: line || cur.artist, sub2: line ? cur.artist : '',
                    bar: cur.duration ? (position() - offset()) / cur.duration : null, small: [cur.title, line || cur.artist] };
            }, { fps: 1 });

            /* ---------- the line being sung on the head-up display (Settings > Lyrics > On the HUD) ---------- */
            const HUD_SIZE = { small: 26, medium: 32, large: 40, xl: 48 }, HUD_W = { narrow: 420, medium: 520, wide: 640 }, HUD_LIFT = { higher: -50, normal: 0, lower: 50 };
            const hudLyr = new HudLyrics(log, () => {
                if (settings.get('hud_lyrics') !== true || !cur || !clk) return null;
                const lyr = lyricsNow();
                if (lyr.state !== 'synced') return null;
                const p = position() + LEAD_MS;
                // (the line shows LEAD_MS early to be read; its words light on the song's own time, Dec 8)
                return { lines: lyr.lines, i: LyricsLib.lineAt(lyr.lines, p), p: p - LEAD_MS, playing: !!clk.playing, mode: settings.get('translation') || 'en',
                    trv: translator.ver, size: HUD_SIZE[settings.get('hud_size')] || 32, width: HUD_W[settings.get('hud_width')] || 520,
                    rows: Number(settings.get('hud_rows')) || 3, lift: HUD_LIFT[settings.get('hud_place')] || 0 };
            }, () => ({ bold: F_BOLD, med: F_MED }));
            setInterval(guard('hud lyrics', () => hudLyr.tick()), 60);   // (150 ms: a new line came up to 0.15 s late)

            /*
             * PROBE: everything the car reports (the Probe tab; the Probe bar button where the kit can't run the
             * screen). Pages: the values, the media interfaces in the catalog, the subscriptions.
             */
            let page = 0, vpage = 0;
            const PAGES = ['Values the car sends', 'Media interfaces in the catalog', 'Subscriptions'];
            const PROBE_BTNS = ['BTN_PAGE', 'BTN_MORE', 'BTN_SAVE'];
            // the bar's buttons (software renderer only: where the kit runs the screen they are hidden anyway)
            let shownKey = '';
            let ownNow = false;       // the kit runs the screen (full screen): BMW's bar is the kit's to hide, not ours
            const showButtons = (force) => {
                if (ownNow) return;
                const key = probe + '|' + !!clk;
                if (key === shownKey && !force) return;
                shownKey = key;
                PROBE_BTNS.forEach((b) => ui.visible(b, probe));
                ui.visible('BTN_SYNC', false);   // (the Sync button: gone, Dec 9)
                ui.text('BTN_PROBE', probe ? 'Lyrics' : 'Probe');
            };
            ctx.onLayout(guard('layout', () => showButtons(true)));
            showButtons();
            setInterval(guard('buttons', () => { if (!idle) showButtons(); }), 3000);
            ui.onClick('BTN_PROBE', guard('probe', () => { probe = !probe; page = 0; vpage = 0; showButtons(); }));
            const nextPage = () => { page = (page + 1) % PAGES.length; vpage = 0; };
            ui.onClick('BTN_PAGE', guard('page', nextPage));
            ui.onClick('BTN_MORE', guard('more', () => { vpage++; }));
            const report = () => {
                const L = ['Car Lyrics ' + VERSION + ' probe, ' + new Date().toISOString(), ''];
                L.push('== track picked: ' + (cur ? JSON.stringify(cur) : 'none') + (clk ? ', clock ' + JSON.stringify(clk) : ', no time from the car'), '');
                L.push('== subscriptions');
                np.status().forEach((s) => L.push(s.iface + ' / ' + s.instance + ': ' + (s.available ? 'available' : 'not available') + ', ' + s.fields + ' fields' + (s.error ? ', error ' + s.error : '')));
                L.push('', '== values (newest first)');
                np.values().forEach((v) => L.push(v.key + ' = ' + v.text + (v.changes ? '  (' + v.changes + ' changes)' : '')));
                L.push('', '== catalog (' + (catalog.error ? 'error ' + catalog.error : catalog.total + ' interfaces') + '): interfaces naming a title, artist, album or now-playing data');
                catalog.hits.forEach((h) => L.push(h.iface + ': ' + h.words.join(', ')));
                return L.join('\n') + '\n';
            };
            const reportFile = path.join(ctx.dataDir, 'carlyrics-probe.txt');
            let lastReport = '';
            const saveReport = () => {
                const r = report();
                if (r.slice(r.indexOf('\n')) === lastReport) return false;
                lastReport = r.slice(r.indexOf('\n'));
                fs.writeFileSync(reportFile, r);
                return true;
            };
            const saveNow = () => { saveReport(); say('Saved to ' + reportFile, 5000); };
            ui.onClick('BTN_SAVE', guard('save', saveNow));
            setInterval(guard('report', () => { if (!idle && np.values().length) saveReport(); }), REPORT_MS);

            // the values that say most about what is playing first: metadata, item, title, state, time
            const RANK = /metadata|item|title|artist|album|state|time|track|song/i;
            async function drawProbe() {
                const t = ctx.theme(), cv = ctx.canvas(W, H).clear(t.bg), A = FS.area(cv);
                G.frame(cv, t, cv.chrome ? ['Lyrics', 'Probe'] : ['Car Lyrics: probe'], cv.chrome ? 1 : 0, []);
                const PER = Math.max(8, Math.floor((A.h - 120) / 24));
                cv.text(PAGES[page] + '  (' + (page + 1) + '/' + PAGES.length + ')', A.x + 16, A.y + 30, 26, t.text, { font: 'bold', literal: true });
                cv.text(fit(cv, cur ? 'Track: "' + cur.title + '" by "' + cur.artist + '"' + (clk ? ', time from the car' : '') : 'Track: not found yet', 18, 760), A.right - 16, A.y + 30, 18, t.dim, { align: 'right', literal: true });
                let rows = [];
                if (page === 0) {
                    const v = np.values().slice().sort((a, b) => (RANK.test(b.key) ? 1 : 0) - (RANK.test(a.key) ? 1 : 0) || b.changes - a.changes || b.at - a.at);
                    if (!v.length) rows.push('Nothing yet. Play a song on your phone with CarPlay connected.');
                    rows = rows.concat(v.map((x) => x.key.replace('MediaPlayer/', '') + ' = ' + x.text + (x.changes ? '  (' + x.changes + ' changes)' : '')));
                } else if (page === 1) {
                    if (catalog.error) rows.push('Catalog not read: ' + catalog.error);
                    rows = rows.concat(catalog.hits.map((h) => h.iface.replace('de.bmw.infotainment.', '') + ': ' + h.words.join(', ')));
                    if (!catalog.error && !catalog.hits.length) rows.push('No interface in the catalog names a title or an artist.');
                } else {
                    np.status().forEach((s2) => rows.push(s2.iface.split('.').pop() + ' / ' + s2.instance + ': ' + (s2.available ? 'available' : 'not available') + ', ' + s2.fields + ' fields' + (s2.error ? ' - ' + s2.error : '')));
                    rows.push('', 'Report file: ' + reportFile, 'Online: ' + (net.online() ? 'yes' : 'no (lyrics need the Store\'s internet)'));
                }
                const pages = Math.max(1, Math.ceil(rows.length / PER)), pg = vpage % pages;
                rows.slice(pg * PER, pg * PER + PER).forEach((r, k) => cv.text(fit(cv, r, 19, A.w - 32), A.x + 16, A.y + 66 + k * 24, 19, k % 2 ? t.dim : t.text, { literal: true }));
                // the page's buttons where the kit runs the screen
                if (cv.own) {
                    const bw = 200, bh = 52, by = A.bottom - bh;
                    [['Next page', nextPage], ['More', () => { vpage++; }], ['Save report', saveNow]].forEach((b, k) => {
                        const bx = A.right - (3 - k) * (bw + 14);
                        cv.roundRect(bx, by, bw, bh, 14, G.withAlpha(WHITE, 0.07));
                        cv.strokeRoundRect(bx, by, bw, bh, 14, 1, G.withAlpha(WHITE, 0.2));
                        cv.text(b[0].toUpperCase(), bx + bw / 2, by + 33, 17, t.text, { align: 'center', font: 'bold', spacing: 1.5, literal: true });
                        FS.button(cv, 'probe' + k, bx, by, bw, bh, guard('probe button', b[1]), { r: 14, slop: 6 });
                    });
                }
                cv.text((pages > 1 ? 'Page ' + (pg + 1) + ' of ' + pages + (cv.own ? '' : ' (More)') : '') + (toast && Date.now() < toast.until ? '   ' + toast.text : ''), A.x + 16, A.bottom - 18, 16, t.dim, { literal: true });
                await ui.image('MAIN_GFX', cv);
            }

            /* ---------- start: the catalog (one read), then the subscriptions ---------- */
            catalog = NP.scanCatalog();
            log.info('catalog: ' + (catalog.error ? 'error ' + catalog.error : catalog.total + ' interfaces, ' + catalog.hits.length + ' look like media'));
            np.start().then(() => log.info('subscribed: ' + JSON.stringify(np.status())), (e) => log.error('nowplaying start: ' + (e && e.stack || e)));

            /* ---------- BMW's volume signal: logged only, to learn its values (Nov 23: the top strip it opened showed no volume
             * bar, and pausing sent it too). Next: Car Lyrics' own volume pill, from what this log shows. ---------- */
            (async () => {
                if (!ctx.signals || !ctx.signals.proxy) return;
                try {
                    const vp = await ctx.signals.proxy('org.genivi.am.commandinterface.CommandControl', '1');
                    await ctx.signals.on(vp, 'volumeChanged', guard('volume', (v) => {
                        const n = Number(v && v.volume);
                        if (!isFinite(n) || (v && v.sinkID !== undefined && v.sinkID !== 1)) return;
                        // only a real change shows (pausing sends the same level again); the first value is just kept
                        if (vol.last !== null && n !== vol.last) { vol.show = { n: n, at: vol.show && Date.now() - vol.show.until < 0 ? vol.show.at : Date.now(), until: Date.now() + VOL_HOLD_MS }; busy(Date.now() + VOL_HOLD_MS + 400); }
                        vol.last = n;
                    }), log);
                    log.info('volume: watching');
                } catch (e) { log.info('volume: not available (' + e.message + ')'); }
            })();

            /* ---------- idle off screen: a minute after the screen goes, nothing runs until it's back ---------- */
            // the app can't quit itself (an app that exits on its own gets its data wiped by the head unit), so it goes
            // quiet instead: subscriptions closed, timers skip, caches dropped, memory collected
            let idleTimer = null;
            const goIdle = guard('idle', () => {
                idleTimer = null;
                if (idle || (ui.isVisible && ui.isVisible('MAIN'))) return;
                idle = true;
                np.pause();
                // the song on screen, its cover and its lyrics stay (Dec 16, Aref: coming back showed a flash of green,
                // the empty page's colours, then everything loaded again with a stutter): the page comes back as it was
                // at once; everything else goes
                const keepA = cur ? ART.Artwork.key({ title: cur.title, artist: cur.artist, album: cur.album }) : null;
                if (artwork.cache) Array.from(artwork.cache.keys()).forEach((k) => { if (k !== keepA) artwork.cache.delete(k); });
                const keepL = cur ? LyricsLib.Lyrics.key({ title: cur.title, artist: cur.artist, album: cur.album, duration: cur.duration }) : null;
                if (lyrics.cache) Array.from(lyrics.cache.keys()).forEach((k) => { if (k !== keepL) lyrics.cache.delete(k); });
                if (typeof global.gc === 'function') { try { global.gc(); } catch (e) { /* */ } }
                log.info('idle: off screen, subscriptions closed');
            });
            if (ui.onVisible) ui.onVisible(guard('visible', (name, v) => {
                if (name !== 'MAIN') return;
                if (!v) { if (!idleTimer && !idle) idleTimer = setTimeout(goIdle, IDLE_MS); return; }
                // back on screen (from Settings, another app): BMW may have put its bar back; in full screen, hide it again
                if (ownNow && ctx.display && ctx.display._hmiBar) { ctx.display.hmiBarHidden = null; try { ctx.display._hmiBar(); } catch (e) { /* older kit */ } }
                if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
                if (idle) {
                    idle = false;
                    // the song's time while away: on from where it was (the car's next time update corrects it)
                    if (clk && clk.playing) { const n = Date.now(); clk.pos = Math.min(clk.pos + (n - clk.at), (cur && cur.duration) || Infinity); clk.at = n; clk.slew = null; }
                    np.start().then(() => log.info('awake: subscribed again'), (e) => log.error('nowplaying restart: ' + (e && e.message)));
                }
            }));
            if (ui.isVisible && !ui.isVisible('MAIN')) idleTimer = setTimeout(goIdle, IDLE_MS);
            log.info('started ' + VERSION);
        } catch (e) {
            log.error('start: ' + (e && e.stack || e));
        }
    },
});
