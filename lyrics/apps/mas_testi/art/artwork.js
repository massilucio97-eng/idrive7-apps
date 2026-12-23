'use strict';
/**
 * artwork.js - the album art for a song, and the blurred backdrop made from it.
 *
 * The cover comes first from the car itself: BMW's media service saves the phone's artwork for the song playing
 * (CarPlay sends it) as a JPEG on a RAM disk, and names it in the song's metadata (COVER_FILE, e.g.
 * /tmp/mediaramdisk_hu/covers/cover_MGU_MediaEngineWifi_7.jpg, readable by apps): no internet needed, and
 * exactly what Apple Music shows. Without it (no file, not readable), Apple's iTunes Search API (free, no key). It is decoded on the car (vendor/jpeg_decoder.js)
 * into two pixel pictures:
 *
 *   cover: ART_PX x ART_PX, centre-cropped, corners rounded in its alpha
 *   blur:  BG_W x BG_H, the cover heavily blurred and darkened, drawn stretched behind the whole page
 *   blur2: the same from the cover turned round, a second layer drifting the other way
 *          (the renderer scales pictures by the nearest pixel, and a blur this soft shows no steps)
 *
 *   const art = new Artwork(request, log);
 *   art.get({ title, artist, album })   // { state: 'none' | 'loading' | 'ready' | 'missing', cover, blur, tint, colours }
 *
 * request(method, host, path, headers) -> Promise<{ status, body: Buffer }> (net/http.js).
 * Node 8: no ?., ??, object spread or optional catch binding.
 */
const querystring = require('querystring');
const url = require('url');
const LyricsLib = require('./lyrics');
const PX = require('./px');       // the pixel work in WebAssembly (Dec 22); the JavaScript below only where it can't run

const ART_PX = 480;           // the cover's pixels (drawn ~380 logical px, ~440 screen px; 600 cost a third more memory and decoding)
const ART_R = 0.04;           // its corner radius, share of its side
const BG_W = 400, BG_H = 150; // the backdrop's pixels (drawn ~1600 x 600 logical)
const BLUR = 18;              // the backdrop's box-blur radius (px of BG_W), three passes ~ a gaussian
const DIM = 0.55;             // the backdrop's brightness (Apple Music: the blur under a 50 % black layer)
const SATURATE = 1.5;         // ... and its colour (Apple Music: saturate(1.5))
const RETRY_MS = 60000;       // a failed lookup is tried again after this long
const CACHE = 6;              // covers kept decoded by default (a song played again, skipping back: at once); opts.cache
const SETTLE_MS = 300;        // skipping fast: a song is looked up once it has been current this long ...
const SKIP_MS = 4000;
const CAR_DIR = '/tmp/mediaramdisk_hu/covers/';   // where the car's media service writes the playing song's cover
const CAR_SLACK_MS = 1500;      // the file the car named for this song may be written this long before the song's first request (the app may ask late)
const EARLY_MS = 250;           // ... any other file, this long before the last moment the song before was still on
const MISSING_MS = 600000;    // no match found: asked again after 10 min (a skip can send a half-changed title)
// The head unit gives each app a small disk quota for files it writes itself (Car Lyrics: 14.6 MB, all of it used by
// 0.16.x's 25 MB of decoded covers; then every write failed: covers, lyrics, settings, the screen's own pictures).
// Files the homelab copies in belong to another user and don't count. Our own covers (iTunes, the car's, decoded
// pixels) stay under OWN_MAX together, the oldest let go first.
const OWN_MAX = 5e6;
const SAME_ARTIST_MS = 12000;     // the car's picture taken this recently by the same artist's song: this one's too (_sameSource)
// covers both apps share (Dec 20, Aref: Car Lyrics and ETA Bar's widget showed a song's cover at different times, either
// one first): /tmp (RAM, emptied on a restart, outside the apps' disk quota; each app's own folder is closed to the
// other). Whoever gets this song's picture first (the car's file, or iTunes) puts a copy there under its title and
// artist; the other takes it from there at once. At most SHARED_MAX files each.
const SHARED_MAX = 40;
const STALE_SAME_MS = 6000;     // the last song's picture byte for byte: waited on this long for the car's new one (_fromCar)
const CAR_POLL_MS = 50;         // (Dec 21: 100) how often the car's folder is looked at for this song's picture while it writes it
const CAR_TRIES = 48;           // ... this many times (~2.4 s, as before)
const CAR_FIRST_TRIES = 8;      // ~0.4 s (24 till Dec 22): how long the car's own picture is waited for before a kept cover not known to be this album's
const SAME_LOOK = 9;            // two covers' 8 x 8 colours this close on average (of 255): the same picture (sameLook)
// decoded covers: <hash>.<px>.rgba.z (zlib of the opts.px square RGBA), ours or the homelab's (made from its pack)

/** Lower-case words only, for comparing names ("Lil' Uzi Vert" ~ "lil uzi vert"). */
function norm(s) { return (LyricsLib.foldAscii || LyricsLib.fold)(String(s || '')).toLowerCase().replace(/\(.*?\)|\[.*?\]/g, '').replace(/[^a-z0-9]+/g, ' ').trim(); }

/**
 * The best iTunes result for the song: the same album counts most (a song is on its single, its album and
 * compilations, each with its own cover; the one playing is the one Apple Music shows), then title and artist.
 */
function pick(results, track) {
    const list = (results || []).filter((r) => r && r.artworkUrl100);
    if (!list.length) return null;
    const t = norm(LyricsLib.baseTitle(track.title)), a = norm(String(track.artist || '').split(/,|&| feat\.? | x /i)[0]);
    const score = (r) => {
        const rt = norm(LyricsLib.baseTitle(r.trackName)), ra = norm(r.artistName);
        let s = 0;
        if (rt === t) s += 4; else if (rt.indexOf(t) >= 0 || t.indexOf(rt) >= 0) s += 2;
        if (a && (ra.indexOf(a) >= 0 || a.indexOf(ra) >= 0)) s += 3;
        if (track.album) {
            const ca = norm(r.collectionName), ta = norm(track.album);
            if (ca === ta) s += 6; else if (ca && ta && (ca.indexOf(ta) >= 0 || ta.indexOf(ca) >= 0)) s += 3;
        }
        if (/various artists/i.test(r.collectionArtistName || '')) s -= 2;          // compilations last
        return s;
    };
    // (Dec 21, Aref: "sometimes the album cover is for a different song": an artist match alone, 3, was enough, so another
    // song by the same artist could win. Now the title, or the exact album, has to match as well as the artist)
    const ok = (r) => {
        const rt = norm(LyricsLib.baseTitle(r.trackName)), ra = norm(r.artistName);
        const title = rt === t || (rt && t && (rt.indexOf(t) >= 0 || t.indexOf(rt) >= 0));
        const artist = !a || ra.indexOf(a) >= 0 || a.indexOf(ra) >= 0;
        const album = !!track.album && norm(r.collectionName) === norm(track.album);
        return artist && (title || album);
    };
    const best = list.filter(ok).map((r) => [score(r), r]).sort((x, y) => y[0] - x[0])[0];
    return best && best[0] >= 3 ? best[1] : null;
}

/** The artwork link at size px (iTunes serves any size: .../100x100bb.jpg -> .../600x600bb.jpg). */
function sized(href, px) { return String(href).replace(/\/\d+x\d+(bb)?(-\d+)?\.(jpg|png|webp)$/i, '/' + px + 'x' + px + 'bb.jpg'); }

/**
 * Bilinear resample of RGBA (sw x sh) to a square n x n, centre-cropped; the corners rounded (radius r px)
 * in the alpha. From G's Music (nickgcode/idrive7-apps, MIT). Returns { px, avg: [r, g, b] }.
 */
function squareResample(src, sw, sh, n, r) {
    // (Dec 18: each column's source and weight worked out once, not per row; the same arithmetic, ~2x faster)
    const side = Math.min(sw, sh), ox = (sw - side) / 2, oy = (sh - side) / 2;
    const out = new Uint8Array(n * n * 4), k = side / n, X0 = new Int32Array(n), WX = new Float32Array(n);
    for (let x = 0; x < n; x++) { const fx = Math.max(0, Math.min(sw - 1.001, ox + (x + 0.5) * k - 0.5)); X0[x] = fx | 0; WX[x] = fx - (fx | 0); }
    let sr = 0, sg = 0, sb = 0;
    for (let y = 0; y < n; y++) {
        const fy = Math.max(0, Math.min(sh - 1.001, oy + (y + 0.5) * k - 0.5)), y0 = fy | 0, wy = fy - y0, row = y0 * sw * 4;
        const cy = r > 0 ? (y < r ? r : y >= n - r ? n - r : -1) : -1;
        for (let x = 0; x < n; x++) {
            const wx = WX[x], a = row + X0[x] * 4, b = a + 4, c = a + sw * 4, d = c + 4, o = (y * n + x) * 4;
            const v0 = (src[a] * (1 - wx) + src[b] * wx) * (1 - wy) + (src[c] * (1 - wx) + src[d] * wx) * wy;
            const v1 = (src[a + 1] * (1 - wx) + src[b + 1] * wx) * (1 - wy) + (src[c + 1] * (1 - wx) + src[d + 1] * wx) * wy;
            const v2 = (src[a + 2] * (1 - wx) + src[b + 2] * wx) * (1 - wy) + (src[c + 2] * (1 - wx) + src[d + 2] * wx) * wy;
            out[o] = v0; out[o + 1] = v1; out[o + 2] = v2;
            sr += out[o]; sg += out[o + 1]; sb += out[o + 2];
            let al = 255;
            if (cy >= 0) {
                const cx = x < r ? r : x >= n - r ? n - r : -1;
                if (cx >= 0) {
                    const dx = x + 0.5 - cx, dy = y + 0.5 - cy, dist = Math.sqrt(dx * dx + dy * dy);
                    al = Math.round(255 * Math.max(0, Math.min(1, r - dist + 0.5)));
                }
            }
            out[o + 3] = al;
        }
    }
    const m = n * n;
    return { px: out, avg: [Math.round(sr / m), Math.round(sg / m), Math.round(sb / m)] };
}

/** One box-blur pass of channel data (w x h floats, 3 channels interleaved) along x, then along y. */
let boxTmp = null;   // (Dec 18) one scratch buffer for every pass, not a new one each time (the GC was ~15 % of the work)
function boxPass(c, w, h, r) {
    if (!boxTmp || boxTmp.length < c.length) boxTmp = new Float32Array(c.length);
    const tmp = boxTmp, win = 2 * r + 1;
    for (let y = 0; y < h; y++) {
        for (let ch = 0; ch < 3; ch++) {
            let acc = 0;
            for (let i = -r; i <= r; i++) acc += c[(y * w + Math.max(0, Math.min(w - 1, i))) * 3 + ch];
            for (let x = 0; x < w; x++) {
                tmp[(y * w + x) * 3 + ch] = acc / win;
                acc += c[(y * w + Math.min(w - 1, x + r + 1)) * 3 + ch] - c[(y * w + Math.max(0, x - r)) * 3 + ch];
            }
        }
    }
    for (let x = 0; x < w; x++) {
        for (let ch = 0; ch < 3; ch++) {
            let acc = 0;
            for (let i = -r; i <= r; i++) acc += tmp[(Math.max(0, Math.min(h - 1, i)) * w + x) * 3 + ch];
            for (let y = 0; y < h; y++) {
                c[(y * w + x) * 3 + ch] = acc / win;
                acc += tmp[(Math.min(h - 1, y + r + 1) * w + x) * 3 + ch] - tmp[(Math.max(0, y - r) * w + x) * 3 + ch];
            }
        }
    }
}

/**
 * The backdrop: the cover (RGBA n x n) scaled to cover w x h, blurred (three box passes), saturation
 * lifted a little and brightness to DIM, as Apple Music's blurred artwork behind its lyrics. RGBA bytes.
 */
function backdrop(px, n, w, h, turned) {
    // cover-fit: the square's middle band, as wide as the page is (turned: the cover upside down and
    // mirrored, a second layer that moves the other way, as Apple Music's background flows)
    const k = n / w, oy = (n - h * k) / 2, c = new Float32Array(w * h * 3);
    for (let y = 0; y < h; y++) {
        let sy = Math.max(0, Math.min(n - 1, Math.round(oy + (y + 0.5) * k)));
        if (turned) sy = n - 1 - sy;
        for (let x = 0; x < w; x++) {
            let sx = Math.max(0, Math.min(n - 1, Math.round((x + 0.5) * k)));
            if (turned) sx = n - 1 - sx;
            const s = (sy * n + sx) * 4, o = (y * w + x) * 3;
            c[o] = px[s]; c[o + 1] = px[s + 1]; c[o + 2] = px[s + 2];
        }
    }
    for (let i = 0; i < 3; i++) boxPass(c, w, h, BLUR);
    const out = new Uint8Array(w * h * 4);
    for (let i = 0, o = 0; i < c.length; i += 3, o += 4) {
        const r = c[i], g = c[i + 1], b = c[i + 2], l = 0.3 * r + 0.59 * g + 0.11 * b;
        const sat = (v) => Math.max(0, Math.min(255, (l + (v - l) * SATURATE) * DIM));
        out[o] = sat(r); out[o + 1] = sat(g); out[o + 2] = sat(b); out[o + 3] = 255;
    }
    return out;
}

/**
 * Both page backdrops at once (Dec 18): the band built at half size with half the blur radius, then scaled up
 * smoothly (mean difference 0.3 of 255 from backdrop(), invisible under a radius-18 blur), and the turned one is
 * that picture rotated 180 degrees (the cover upside down and mirrored, the band centred: the same picture). ~3x
 * less work than two backdrop() calls. [blur, blur2].
 */
function backdrops(px, n, w, h) {
    const hw = w >> 1, hh = h >> 1, k = n / hw, oy = (n - hh * k) / 2, c = new Float32Array(hw * hh * 3);
    for (let y = 0; y < hh; y++) {
        const y0 = oy + y * k, y1 = y0 + k;
        for (let x = 0; x < hw; x++) {
            // the average of the source pixels under this one (a 2.4 px step: a 3 x 3 sample), not one pixel
            let r = 0, g = 0, b = 0, m = 0;
            for (let sy = Math.floor(y0); sy < y1; sy += 1.2) for (let sx = Math.floor(x * k); sx < (x + 1) * k; sx += 1.2) {
                const s = ((Math.min(n - 1, sy | 0)) * n + Math.min(n - 1, sx | 0)) * 4; r += px[s]; g += px[s + 1]; b += px[s + 2]; m++;
            }
            const o = (y * hw + x) * 3; c[o] = r / m; c[o + 1] = g / m; c[o + 2] = b / m;
        }
    }
    for (let i = 0; i < 3; i++) boxPass(c, hw, hh, BLUR / 2);
    const a = new Uint8Array(w * h * 4), t = new Uint8Array(w * h * 4);
    for (let y = 0; y < h; y++) {
        const fy = Math.min(hh - 1.001, Math.max(0, (y + 0.5) / 2 - 0.5)), y0 = fy | 0, wy = fy - y0;
        for (let x = 0; x < w; x++) {
            const fx = Math.min(hw - 1.001, Math.max(0, (x + 0.5) / 2 - 0.5)), x0 = fx | 0, wx = fx - x0;
            const i00 = (y0 * hw + x0) * 3, i01 = i00 + 3, i10 = i00 + hw * 3, i11 = i10 + 3;
            const R = (c[i00] * (1 - wx) + c[i01] * wx) * (1 - wy) + (c[i10] * (1 - wx) + c[i11] * wx) * wy;
            const G = (c[i00 + 1] * (1 - wx) + c[i01 + 1] * wx) * (1 - wy) + (c[i10 + 1] * (1 - wx) + c[i11 + 1] * wx) * wy;
            const B = (c[i00 + 2] * (1 - wx) + c[i01 + 2] * wx) * (1 - wy) + (c[i10 + 2] * (1 - wx) + c[i11 + 2] * wx) * wy;
            const l = 0.3 * R + 0.59 * G + 0.11 * B;
            let r = (l + (R - l) * SATURATE) * DIM, g = (l + (G - l) * SATURATE) * DIM, b = (l + (B - l) * SATURATE) * DIM;
            r = r < 0 ? 0 : r > 255 ? 255 : r; g = g < 0 ? 0 : g > 255 ? 255 : g; b = b < 0 ? 0 : b > 255 ? 255 : b;
            const o = (y * w + x) * 4, q = ((h - 1 - y) * w + (w - 1 - x)) * 4;
            a[o] = r; a[o + 1] = g; a[o + 2] = b; a[o + 3] = 255;
            t[q] = r; t[q + 1] = g; t[q + 2] = b; t[q + 3] = 255;
        }
    }
    return [a, t];
}
/**
 * Apple Music's flowing background is the cover's colours swirling, not one blurred picture sliding: the colour
 * blobs. Nine patches of the cover (a 3 x 3 grid, each half the cover wide) are compared by their average colour and
 * the BLOB_N most different are kept (the first is the most colourful); each is blurred, lifted like the backdrop
 * (a little brighter) and faded to clear towards a soft round edge. RGBA bytes, BLOB_PX square, straight alpha.
 */
const BLOB_PX = 128, BLOB_N = 4;
let blobFade = null;
/** The blobs' round fade (their alpha), BLOB_PX square: worked out once. */
function fadeOf() {
    const B = BLOB_PX, hb = (B - 1) / 2;
    if (!blobFade) { blobFade = new Uint8Array(B * B); for (let y = 0; y < B; y++) for (let x = 0; x < B; x++) { const d = Math.min(1, Math.hypot(x - hb, y - hb) / hb), f = 1 - d * d * (3 - 2 * d); blobFade[y * B + x] = Math.round(255 * Math.pow(f, 1.4)); } }
    return blobFade;
}
function blobs(px, n) {
    const side = Math.round(n / 2), spots = [];
    for (let gy = 0; gy < 3; gy++) for (let gx = 0; gx < 3; gx++) {
        const x0 = Math.round((n - side) * gx / 2), y0 = Math.round((n - side) * gy / 2);
        let r = 0, g = 0, b = 0, k = 0;
        for (let y = y0 + 4; y < y0 + side - 4; y += 4) for (let x = x0 + 4; x < x0 + side - 4; x += 4) { const i = (y * n + x) * 4; r += px[i]; g += px[i + 1]; b += px[i + 2]; k++; }
        r /= k; g /= k; b /= k;
        spots.push({ x0, y0, c: [r, g, b], sat: Math.max(r, g, b) - Math.min(r, g, b) });
    }
    const dist = (a, b) => Math.hypot(a.c[0] - b.c[0], a.c[1] - b.c[1], a.c[2] - b.c[2]);
    const picked = [spots.slice().sort((a, b) => b.sat - a.sat)[0]];
    while (picked.length < BLOB_N) {
        let best = null, bestD = -1;
        spots.forEach((sp) => { if (picked.indexOf(sp) >= 0) return; const d = Math.min.apply(null, picked.map((q) => dist(q, sp))); if (d > bestD) { bestD = d; best = sp; } });
        picked.push(best);
    }
    const B = BLOB_PX, k = side / B, fade = fadeOf();
    const SA = SATURATE * 1.15, DI = DIM * 1.25;
    const all = [];
    for (const sp of picked) {
        const c = new Float32Array(B * B * 3);
        for (let y = 0; y < B; y++) for (let x = 0; x < B; x++) {
            const sx = Math.min(n - 1, Math.round(sp.x0 + (x + 0.5) * k)), sy = Math.min(n - 1, Math.round(sp.y0 + (y + 0.5) * k));
            const s = (sy * n + sx) * 4, o = (y * B + x) * 3;
            c[o] = px[s]; c[o + 1] = px[s + 1]; c[o + 2] = px[s + 2];
        }
        for (let i = 0; i < 3; i++) boxPass(c, B, B, 9);
        const out = new Uint8Array(B * B * 4);
        for (let i = 0, o = 0, q = 0; i < B * B; i++, o += 3, q += 4) {
            const r0 = c[o], g0 = c[o + 1], b0 = c[o + 2], l = 0.3 * r0 + 0.59 * g0 + 0.11 * b0;
            const r = (l + (r0 - l) * SA) * DI, g = (l + (g0 - l) * SA) * DI, b = (l + (b0 - l) * SA) * DI;
            out[q] = r < 0 ? 0 : r > 255 ? 255 : r; out[q + 1] = g < 0 ? 0 : g > 255 ? 255 : g; out[q + 2] = b < 0 ? 0 : b > 255 ? 255 : b;
            out[q + 3] = fade[i];   // no visible rim: fades from the middle out
        }
        all.push(out);
    }
    return all;
}

/** A cover's look: the average colours of its 8 x 8 parts (RGBA n x n). */
function lookOf(px, n) {
    const out = new Float32Array(192), c = n / 8, st = Math.max(1, Math.floor(c / 6));
    for (let gy = 0; gy < 8; gy++) for (let gx = 0; gx < 8; gx++) {
        let r = 0, g = 0, b = 0, k = 0;
        for (let y = Math.floor(gy * c + st / 2); y < (gy + 1) * c; y += st) for (let x = Math.floor(gx * c + st / 2); x < (gx + 1) * c; x += st) { const i = (y * n + x) * 4; r += px[i]; g += px[i + 1]; b += px[i + 2]; k++; }
        const o = (gy * 8 + gx) * 3; out[o] = r / k; out[o + 1] = g / k; out[o + 2] = b / k;
    }
    return out;
}
/** The same picture, whoever compressed it (the car's, iTunes', the homelab's)? */
function sameLook(a, b) {
    if (!a || !b) return false;
    let d = 0;
    for (let i = 0; i < 192; i++) d += Math.abs(a[i] - b[i]);
    return d / 192 < SAME_LOOK;
}

class Artwork {
    /**
     * opts: { px: the cover's side (default ART_PX), blur: false to skip the page backdrops (ETA Bar draws its own),
     * dir: a folder for a disk cache of the downloaded JPEGs, ownMax: bytes our own files there may use (default
     * OWN_MAX; Infinity on the homelab), quickOnly: block averages are plenty where there's no WebAssembly }.
     */
    constructor(request, log, decode, opts) {
        this.request = request;
        this.log = log;
        this.decode = decode || require('./jpeg_decoder');
        PX.load().catch((e) => log.warn('artwork: covers in JavaScript, slowly (' + e.message + ')'));
        this.opts = Object.assign({ px: ART_PX, blur: true, dir: null, cache: CACHE }, opts);
        this.cache = new Map();      // key -> entry
        this.busy = new Set();
        this._trim();                // frees the quota an older version filled
        // once (Dec 21): our covers kept as 'the car's own' before the same-bytes check (again Dec 22: and before files had owners) may hold the song before's picture,
        // and Car Lyrics trusts that mark on every play; the marks go, so each is checked against the car once more
        if (this.opts.dir && this.opts.trustReady) {
            const fs = require('fs'), path = require('path'), flag = path.join(this.opts.dir, '.car-marks-v3');
            if (!fs.existsSync(flag)) {
                let n = 0;
                this._ownList().forEach((x) => { n++; fs.unlink(path.join(this.opts.dir, x.n + '.car'), () => {}); });
                fs.writeFile(flag, '', () => {});
                if (n) this.log.info('artwork: our ' + n + ' kept covers checked against the car again (marks reset once)');
            }
        }
        this.want = { k: null, since: 0 };
        this.owner = new Map();
        this._dropOwnRaw();
        this.ver = 0;                // bumped whenever a cover becomes ready (the screen uploads it once)
        if (this.opts.dir) { try { require('fs').mkdirSync(this.opts.dir); } catch (e) { /* there */ } }
        // (Dec 15) an app with quickOnly kept block-average (1/8 size) pixels as covers until now: those go, once
        if (this.opts.dir && this.opts.quickOnly) {
            const fs = require('fs'), path = require('path'), mark = path.join(this.opts.dir, '.kept-v2');
            if (!fs.existsSync(mark)) {
                let k = 0;
                try { fs.readdirSync(this.opts.dir).forEach((x) => { if (/\.rgba\.z$/.test(x)) { try { fs.unlinkSync(path.join(this.opts.dir, x)); k++; } catch (e) { /* */ } } }); } catch (e) { /* */ }
                try { fs.writeFileSync(mark, '1'); } catch (e) { /* */ }
                this.log.info('artwork: ' + k + ' kept covers made from block averages removed (blurry)');
            }
        }
    }

    static key(track) { return norm(track.title) + '|' + norm(track.artist) + '|' + norm(track.album); }

    /** The entry for track; starts a lookup when there is none (or a failed one is old). */
    get(track) {
        if (!track || !track.title) return { state: 'none' };
        const k = Artwork.key(track), e = this.cache.get(k), now = Date.now();
        // offline, iTunes failed: once the car names its own cover file, try again at once
        const again = e && (e.state === 'error' || e.state === 'missing') && track.cover && e.cover0 !== track.cover;
        // (the car's name for this song's picture, as soon as it comes: _fromCar, already watching the folder, goes by it)
        if (this.want.k === k && track.cover) this.want.cover = track.cover;
        if (this.want.k === k || !this.want.k) this.askedAt = now;
        // whose picture each of the car's files is: the song its metadata named it for, last
        if (track.cover) { this.owner.delete(track.cover); this.owner.set(track.cover, { k: k, album: norm(track.album || ''), artist: norm(String(track.artist || '').split(/,|&/)[0]) }); if (this.owner.size > 40) this.owner.delete(this.owner.keys().next().value); }
        // the car rewrote its file after we read it (we caught the last song's picture): read it again
        if (e && e.state === 'ready' && e.src === 'car' && track.cover === e.carPath && now - (e.checkedAt || 0) > 1000 && !this.busy.has(k + '#car')) {
            e.checkedAt = now;
            try {
                if (require('fs').statSync(track.cover).mtime.getTime() > e.carMtime + 200) {
                    this._carInto(k, track);
                }
            } catch (x) { /* gone */ }
        }
        // a cover from iTunes or the disk while the car has its own file: the car's wins (it's what Apple Music shows)
        // (opts.trustReady, Car Lyrics, Dec 18: not when the cover in hand is the car's own picture kept on disk, or
        // iTunes' for this exact album, which is what CarPlay shows: decoding the car's file again was the stall on
        // every skip to a prepared song)
        const trusted = this.opts.trustReady && e && (e.fromCar || e.albumMatch);
        if (e && e.state === 'ready' && e.src !== 'car' && e.carTried !== (track.cover || 'folder') && !this.busy.has(k + '#car') && !trusted) {
            e.carTried = track.cover || 'folder';
            this._carInto(k, track);
        }
        // no cover (offline, iTunes failed) and the car may have written this song's picture since: look again (every 2 s)
        if (e && (e.state === 'error' || e.state === 'missing') && now - (e.carScanAt || 0) > 2000 && !this.busy.has(k + '#car') &&
            this.want.k === k && (now - this.want.since < 60000 || now - (e.carScanAt || 0) > 5000)) {   // (then every 5 s, the whole song)
            e.carScanAt = now;
            this._carInto(k, track);
        }
        if (e && !again && !(e.state === 'error' && now - e.at > RETRY_MS) && !(e.state === 'missing' && now - e.at > MISSING_MS)) return e;
        // (the song began somewhere between the last time the one before was asked for and now)
        if (this.want.k !== k) this.want = { began: Math.max(this.askedAt || 0, now - 10000), k: k, cover: track.cover || null, since: now - (now - this.want.since >= SKIP_MS ? SETTLE_MS : 0) };
        // one lookup at a time, for the song that has stayed current: fast skips start nothing
        const settled = now - this.want.since >= SETTLE_MS || !!track.cover || (this.opts.dir && this._file(k) && require('fs').existsSync(this._file(k)));
        // the song that stays current may start beside one older lookup still on its way (at most two)
        // (till Dec 22 a song whose picture the car hadn't named yet waited here 1.2 s, even with its cover on the disk,
        // decoded: the car's log, "I Was Never There": lyrics after 16 ms, the cover not looked for till 0.9 s. The car's
        // folder is watched in _fromCar anyway, by the name as soon as it comes)
        if (!this.busy.has(k) && this.busy.size < 2 && settled) {
            this.busy.add(k);
            // (always let go of the lookup: Dec 10, Aref: after a couple of skips ETA Bar showed no covers until the app
            // restarted. A song skipped past while shown natively loads to null; _put(null) threw, the .then that let go
            // never ran, and two such songs kept busy full for good, so no song was looked up again)
            const done = () => this.busy.delete(k);
            this._load(track).then((v) => { if (v) this._put(k, v); }, (err) => {
                this.log.warn('artwork: ' + (err && err.message));
                this._put(k, { state: 'error', at: Date.now(), cover0: track.cover });
            }).then(done, done);
        }
        return e || { state: 'loading' };
    }

    /**
     * The next song's cover ahead of time (Dec 2, Aref: skips took long to show the cover): looked up and decoded
     * into the cache while nothing else loads, so a skip finds it ready. The car's own file is the current song's
     * only, so this goes by the disk, the homelab's pack and iTunes.
     */
    prefetch(track) {
        if (!track || !track.title) return;
        const k = Artwork.key(track), e = this.cache.get(k);
        if ((e && (e.state === 'ready' || e.state === 'missing')) || this.busy.has(k) || this.busy.size > 0) return;
        this.busy.add(k);
        const t0 = Date.now();
        const done = () => this.busy.delete(k);
        this._load(Object.assign({}, track, { cover: null }), true).then((v) => {
            if (!v) return;
            // (Dec 18: its own quick soft picture, put on the way, counted as 'ready' and the sharp one was dropped: the
            // skip then found the soft one and decoded the car's file all over again)
            const had = this.cache.get(k);
            if (!had || had.state !== 'ready' || had.soft) this._put(k, v);
            this.log.info('artwork: next song ready ahead in ' + (Date.now() - t0) + ' ms ("' + track.title + '")');
        }, (err) => this.log.info('artwork: next song not loaded ahead: ' + (err && err.message))).then(done, done);
    }

    /**
     * The car's own picture for the song k shows, looked for again. The same picture as the one on screen (sameLook):
     * nothing changes there, it's only known to be right from now on (marked, so the next play trusts it at once).
     */
    _carInto(k, track) {
        const f = this._file(k), done = () => this.busy.delete(k + '#car');
        this.busy.add(k + '#car');
        this._fromCar(track, f).then((v) => {
            if (!v || v.skipped) return;
            const e = this.cache.get(k);
            if (e && e.state === 'ready' && e.src !== 'car' && sameLook(e.look, v.look)) {
                e.fromCar = true;
                this.log.info('artwork: the car\'s picture is the ' + e.src + ' one: kept as it is, known right from now on');
                return;
            }
            if (e && e.state === 'ready') this.log.info('artwork: the car\'s own picture replaces the ' + e.src + ' cover (another picture)');
            this._put(k, v);
        }, () => {}).then(done, done);
    }

    _put(k, v) {
        if (!v) return;                 // (nothing for a song skipped past)
        if (v.state === 'ready') v.ver = ++this.ver;
        if (v.artist === undefined) { const q = k.split('|'); v.artist = norm(String(q[1] || '')); v.album = q[2] || ''; }
        const was = this.cache.get(k);
        if (was && was.checkedAt) v.checkedAt = was.checkedAt;      // (get(): the car's file looked at once a second, not at every new cover)
        this.cache.delete(k);
        this.cache.set(k, v);
        while (this.cache.size > this.opts.cache) this.cache.delete(this.cache.keys().next().value);
    }

    /** The shared copy of track's picture: <hash>.car.jpg (the car's own) or <hash>.jpg (iTunes); null without opts.shared. */
    _sharedFile(track, car) {
        if (!this.opts.shared || !track || !track.title) return null;
        const h = require('crypto').createHash('sha1').update('s1|' + norm(track.title) + '|' + norm(String(track.artist || '').split(/,|&/)[0])).digest('hex').slice(0, 16);
        return require('path').join(this.opts.shared, h + (car ? '.car.jpg' : '.jpg'));
    }
    _sharedCar(track) { const f = this._sharedFile(track, true); try { return f && require('fs').statSync(f).size > 100 ? f : null; } catch (e) { return null; } }
    _shareDir() {
        if (this._sharedOk) return true;
        const fs = require('fs');
        // world-writable with the sticky bit, as /tmp: both apps (other users) write; each removes only its own
        try { fs.mkdirSync(this.opts.shared, { recursive: true }); } catch (e) { /* there */ }
        try { fs.chmodSync(this.opts.shared, 0o1777); } catch (e) { /* the other app made it */ }
        // once: copies left half-written by an app that stopped mid-copy (a small folder: at most ~80 files)
        fs.readdir(this.opts.shared, (e, names) => (names || []).filter((n) => n.endsWith('.tmp')).forEach((n) => {
            const f = require('path').join(this.opts.shared, n);
            fs.stat(f, (e2, st) => { if (!e2 && Date.now() - st.mtimeMs > 60000) fs.unlink(f, () => {}); });
        }));
        this._sharedOk = true;
        return true;
    }
    /** A copy of the car's file for the other app (async; written beside and renamed, so it's never read half done). */
    _shareCopy(track, file) {
        const out = this._sharedFile(track, true);
        if (!out || !this._shareDir()) return;
        const fs = require('fs'), tmp = out + '.' + process.pid + '.tmp';
        fs.copyFile(file, tmp, (e) => { if (e) return; fs.chmod(tmp, 0o644, () => fs.rename(tmp, out, () => this._shareTrim(out))); });
    }
    _shareOut(track, buf, car) {
        const out = this._sharedFile(track, car);
        if (!out || !buf || !this._shareDir()) return;
        const fs = require('fs'), tmp = out + '.' + process.pid + '.tmp';
        fs.writeFile(tmp, buf, { mode: 0o644 }, (e) => { if (!e) fs.rename(tmp, out, () => this._shareTrim(out)); });
    }
    /** Our own shared copies, newest SHARED_MAX kept (the list in memory: the folder is never listed). */
    _shareTrim(out) {
        const L = this._shared || (this._shared = []), i = L.indexOf(out);
        if (i >= 0) L.splice(i, 1);
        L.push(out);
        while (L.length > SHARED_MAX) require('fs').unlink(L.shift(), () => {});
    }

    _file(k) { return this.opts.dir ? require('path').join(this.opts.dir, require('crypto').createHash('sha1').update('v2|' + k).digest('hex').slice(0, 16) + '.jpg') : null; }

    async _load(track, ahead) {
        const fs = require('fs'), f = this._file(Artwork.key(track)), t0 = Date.now();
        // kept: this song's on this album first, then the homelab's by title and artist alone (Dec 22: the other way round
        // till now, so a cover known to be this album's was passed over for one that wasn't)
        const fAlt = this._file(norm(track.title) + '|' + norm(track.artist) + '|');
        for (const g of f === fAlt ? [f] : [f, fAlt]) {
            const v = g && await this._kept(g);
            if (!v) continue;
            v.src = 'disk'; v.fromCar = g === f && fs.existsSync(f + '.car'); v.albumMatch = g === f && fs.existsSync(f + '.album');
            // not known to be this album's picture (Dec 21: it showed, then the car's replaced it, or it stayed on another
            // album's): the car gets a moment first, so the cover changes once, to the right one
            if (!v.fromCar && !v.albumMatch && !ahead) {
                const car = await this._fromCar(track, f, CAR_FIRST_TRIES);
                if (car && car.skipped) return null;
                if (car) return car;
            }
            this.log.info('artwork: kept cover' + (g === f ? '' : ' (title and artist)') + (v.fromCar ? ', the car\'s own' : v.albumMatch ? ', this album\'s' : '') + ' in ' + (Date.now() - t0) + ' ms');
            return v;
        }
        // the car's own copy of the phone's artwork (offline; the file can come a moment after the metadata)
        // (ahead: the next song, Dec 18: never the car's folder, which only ever holds the song playing now; a prefetch
        // that ran just as the car wrote this song's file gave the next song this song's picture)
        const car = ahead ? null : await this._fromCar(track, f);
        // (a song skipped past while shown natively: nothing more for it, no iTunes search; Dec 9: 4-13 s searches
        // for songs already gone, on the hub's one thread)
        if (car && car.skipped) return null;
        if (car) return car;
        // the other app found it on iTunes already (shared): that picture, no search
        const shIt = ahead ? null : this._sharedFile(track, false);
        if (shIt && fs.existsSync(shIt)) {
            try {
                const buf = fs.readFileSync(shIt), v = await this.fromJpegLater(buf);
                v.src = 'itunes'; if (f) this._save(f, buf, false);
                this.log.info('artwork: iTunes\' picture from the other app (shared) in ' + (Date.now() - t0) + ' ms');
                return v;
            } catch (e) { /* a half-written or unreadable copy: search */ }
        }
        const term = [LyricsLib.baseTitle(track.title), String(track.artist || '').split(/,|&/)[0]].join(' ');
        const q = querystring.stringify({ term: term, media: 'music', entity: 'song', limit: 10 });
        const r = await this.request('GET', 'itunes.apple.com', '/search?' + q, { Accept: 'application/json' });
        if (r.status !== 200) throw new Error('iTunes search HTTP ' + r.status);
        let best = pick((JSON.parse(r.body.toString('utf8')) || {}).results, track);
        // the album known but no song on it found: look the album up itself, its cover is the one Apple Music shows
        if (track.album && !(best && norm(best.collectionName) === norm(track.album))) {
            const qa = querystring.stringify({ term: track.album + ' ' + String(track.artist || '').split(/,|&/)[0], media: 'music', entity: 'album', limit: 10 });
            try {
                const ra = await this.request('GET', 'itunes.apple.com', '/search?' + qa, { Accept: 'application/json' });
                const albums = ra.status === 200 ? ((JSON.parse(ra.body.toString('utf8')) || {}).results || []) : [];
                const a0 = norm(String(track.artist || '').split(/,|&| feat\.? | x /i)[0]);
                const hit = albums.find((x) => x && x.artworkUrl100 && norm(x.collectionName) === norm(track.album) &&
                    (!a0 || norm(x.artistName).indexOf(a0) >= 0 || a0.indexOf(norm(x.artistName)) >= 0));
                if (hit) best = hit;
            } catch (e) { /* the song's result stands */ }
        }
        if (!best) { this.log.info('artwork: none found for "' + track.title + '"'); return { state: 'missing', at: Date.now(), cover0: track.cover }; }
        const t1 = Date.now(), u = url.parse(sized(best.artworkUrl100, this.opts.px));
        const img = await this.request('GET', u.hostname, u.path, {});
        if (img.status !== 200) throw new Error('artwork HTTP ' + img.status);
        const t2 = Date.now(), v = await this.fromJpegLater(img.body);
        v.src = 'itunes';
        // (exact: norm() drops '(Deluxe)', '[Remastered]', and those editions often have their own cover)
        const exact = (x) => (LyricsLib.foldAscii || LyricsLib.fold)(String(x || '')).toLowerCase().replace(/\s+/g, ' ').trim();
        v.albumMatch = !!(track.album && best && exact(best.collectionName) === exact(track.album));
        if (f) this._save(f, img.body, false, v.albumMatch);
        this._shareOut(track, img.body, false);
        this.log.info('artwork: ready in ' + (Date.now() - t0) + ' ms (search ' + (t1 - t0) + ', image ' + (t2 - t1) + ', decode ' + (Date.now() - t2) + ')');
        return v;
    }

    /** The song (its entry) kept here that shows this picture: another song, not of the same album. null: none. */
    _shownBy(look, k, album, artist) {
        let hit = null;
        this.cache.forEach((e, kk) => { if (kk !== k && e.state === 'ready' && !(album && album === e.album && artist === e.artist) && sameLook(e.look, look)) hit = e; });
        return hit;
    }

    /**
     * Whether the car's picture the last song took may be this one's too: the same album (the car keeps one file per
     * album), or the same artist taken moments ago (Dec 20, ETA Bar offline: the title flipped between the HMI's and
     * CarPlay's names for one song, "@ my worst" / "Please Don't Go" by Joel Adams, each flip a new song; the file the
     * other name took was refused for 2.5 minutes and the widget had no cover). Only once the car has written nothing
     * newer in the ~2.4 s it gets (late): a new song with its own picture always gets that.
     */
    _sameSource(track, late) {
        const L = this.lastCar;
        if (!L) return false;
        const artist = norm(String(track.artist || '').split(/,|&/)[0]);
        if (!artist || artist !== L.artist) return false;
        // (the same artist only on the last try: a new picture the car writes within the ~2.4 s always wins)
        return (!!track.album && norm(track.album) === L.album) || (!!late && Date.now() - (L.at || 0) < SAME_ARTIST_MS);
    }

    /** The car's own cover file for track (track.cover), or null: tried for up to ~2.4 s while the car writes it. */
    async _fromCar(track, f, tries) {
        const lastTry = (tries || CAR_TRIES) - 1;
        const fs = require('fs'), t0 = Date.now();
        // the car names its file in the song's metadata only some of the time (Dec 6: 2 songs of ~10): without a name,
        // the newest picture its media service wrote in its folder since this song started (below), so covers come
        // from the car offline too, as BMW's own widget shows them
        const named = !!(track.cover && /^\/tmp\/mediaramdisk/.test(track.cover) && /\.(jpe?g)$/i.test(track.cover));
        if (!named && !fs.existsSync(CAR_DIR) && !this._sharedCar(track)) return null;
        const asked = Artwork.key(track);
        track = named ? track : Object.assign({}, track, { cover: CAR_DIR + '__current__.jpg' });
        // the car reuses a few file names (cover_..._3.jpg): right after a skip the name can still hold the last song's
        // picture. A file older than this song (its first request, less 1.5 s) isn't this song's: wait for the new one.
        // (Dec 7: within those 1.5 s a fast skip took the last song's file: refused below when that song had it)
        const wanted = this.want && this.want.k === asked ? this.want : { since: Date.now(), began: Date.now() };
        // (Dec 22, the simulator: a song whose cover was on the disk never had its car file read, so nothing here knew that file
        // was its. The next song's cover came late, and this took the newest file there: the song before's, kept on disk as
        // this song's from then on. Now a file is only this song's when the car named it for this song, or when it was
        // written after the song began and is named for no other; and a picture another artist's song shows is never taken)
        const fresh = (t) => t >= Math.min(wanted.since, wanted.began || Infinity) - CAR_SLACK_MS;
        const others = (f) => { const o = this.owner.get(f), al = norm(track.album || ''), ar = norm(String(track.artist || '').split(/,|&/)[0]); return !!(o && o.k !== asked && !(al && al === o.album && ar === o.artist)); };
        const mine = (x) => !others(x.f) && (this.owner.has(x.f) ? fresh(x.t) : x.t >= Math.min(wanted.since, wanted.began || Infinity) - EARLY_MS);
        // checked every CAR_POLL_MS, 50 ms (was 300, then 100 till Dec 21: the cover showed up to that long after the car wrote it), still ~2.4 s in all
        for (let i = 0; i <= lastTry; i++) {
            try {
                // the car named it meanwhile (the name comes up to a second after the title)
                if (!named && this.want && this.want.k === asked && /^\/tmp\/mediaramdisk/.test(this.want.cover || '')) track.cover = this.want.cover;
                let file = track.cover, st = null;
                // the other app already has this song's picture from the car (the shared folder): that, no waiting
                // (not when the car has rewritten its named file since that copy was made: Dec 22, the simulator: the old copy was
                // read, found older than the car's file, and read again, ~30 times a second)
                let viaShared = this._sharedCar(track);
                if (viaShared && named) { try { if (fs.statSync(track.cover).mtime.getTime() > fs.statSync(viaShared).mtime.getTime() + 200) viaShared = null; } catch (e) { /* the car's isn't there: the copy */ } }
                if (viaShared) { file = viaShared; st = fs.statSync(file); if (i === 0) this.log.info('artwork: the car\'s picture from the other app (shared)'); }
                else try { st = fs.statSync(file); } catch (e) {
                    // the name in the metadata doesn't exist (often: the car writes the picture under another number):
                    // the newest picture in the same folder written since the song changed
                    const dir = require('path').dirname(file);
                    const pick = fs.readdirSync(dir).filter((n) => /\.jpe?g$/i.test(n)).map((n) => ({ f: require('path').join(dir, n), t: fs.statSync(require('path').join(dir, n)).mtime.getTime() }))
                        .filter(mine).sort((a, b) => b.t - a.t)[0];
                    if (!pick) throw e;
                    file = pick.f; st = fs.statSync(file);
                }
                if (!viaShared && !fresh(st.mtime.getTime())) {
                    // a newer picture in the folder than the named one (the car moved on to another number): that one
                    const dir = require('path').dirname(file);
                    let newer = null;
                    try {
                        newer = fs.readdirSync(dir).filter((n) => /\.jpe?g$/i.test(n)).map((n) => ({ f: require('path').join(dir, n), t: fs.statSync(require('path').join(dir, n)).mtime.getTime() }))
                            .filter(mine).sort((a, b) => b.t - a.t)[0] || null;
                    } catch (e) { /* unreadable */ }
                    // the same album as the last song the car's picture showed: the car keeps the file (Dec 6: these
                    // waited 2.4 s, then went to iTunes, and offline never got a cover)
                    const same = this.lastCar && this.lastCar.file === file && this.lastCar.mtime === st.mtime.getTime() && this._sameSource(track, i === lastTry);
                    if (newer) { file = newer.f; st = fs.statSync(file); }
                    else if (!same) { if (i === lastTry) this.log.info('artwork: the car\'s file is still the last song\'s'); throw Object.assign(new Error('stale'), { code: 'STALE' }); }
                    else if (i === 0) this.log.info('artwork: the same album as the last song: its picture');
                }
                // the picture another song already took (the same file, not rewritten since) isn't this one's, unless
                // it's the same album (the car keeps one file for an album)
                const k0 = Artwork.key(track), mt = st.mtime.getTime();
                if (!viaShared && this.lastCar && this.lastCar.k !== k0 && this.lastCar.file === file && this.lastCar.mtime === mt && !this._sameSource(track, i === lastTry)) {
                    if (i === lastTry) this.log.info('artwork: only the last song\'s picture in the car\'s folder');
                    throw Object.assign(new Error('stale'), { code: 'STALE' });
                }
                // the picture itself, checked against the last song's (Dec 21, Aref: going to a song without lyrics the cover
                // sometimes stayed the last song's): the car reuses its file names, and a file it hadn't rewritten yet passed
                // the time checks now and then; once kept on disk marked as the car's own it was trusted on every play after.
                // The same bytes as the last song's picture, on another album: not this song's. Waited on for STALE_SAME_MS
                // (the car writes the new one); after that it's taken (one song under two names, Dec 20), but never kept or shared
                const buf0 = viaShared ? null : await new Promise((ok) => fs.readFile(file, (e, b) => ok(e ? null : b)));
                const hash = buf0 ? require('crypto').createHash('md5').update(buf0).digest('hex') : null;
                const albumNow = norm(track.album || ''), artistNow = norm(String(track.artist || '').split(/,|&/)[0]);
                let provisional = false;
                if (hash && this._carHash && this._carHash.k !== k0 && this._carHash.h === hash && !(albumNow && albumNow === this._carHash.album && artistNow === this._carHash.artist)) {
                    const since0 = this.want && this.want.k === k0 ? this.want.since : t0;
                    // (another artist: never; a song with no picture of its own keeps the tile, not the last song's)
                    if (Date.now() - since0 < STALE_SAME_MS || artistNow !== this._carHash.artist) {
                        if (i === lastTry) this.log.info('artwork: the car\'s file holds the last song\'s picture (the same bytes): waiting for this song\'s');
                        throw Object.assign(new Error('stale'), { code: 'STALE' });
                    }
                    provisional = true;
                    this.log.info('artwork: the last song\'s picture again after ' + Math.round((Date.now() - since0) / 1000) + ' s: shown, not kept (one song under two names?)');
                }
                const buf = buf0 || await new Promise((ok, no) => fs.readFile(file, (e, b) => (e ? no(e) : ok(b))));
                if (buf.length > 100) {
                    const v = await this.fromJpegLater(buf), other = this._shownBy(v.look, k0, albumNow, artistNow);
                    if (other && (other.artist !== artistNow || Date.now() - wanted.since < STALE_SAME_MS)) {
                        if (i === 0 || i === lastTry) this.log.info('artwork: the car\'s file holds the picture of another song: not taken');
                        throw Object.assign(new Error('stale'), { code: 'STALE' });
                    }
                    if (other) provisional = true;
                    if (hash) this._carHash = { k: k0, h: hash, album: albumNow, artist: artistNow };
                    if (!viaShared) { this.lastCar = { k: k0, file: file, mtime: mt, album: albumNow, artist: artistNow, at: Date.now() }; if (!provisional) this._shareCopy(track, file); }
                    // the app may show it natively (Cluster Render's jpeg op): the file is this song's
                    if (this.opts.onCarFile) { try { this.opts.onCarFile(track, file); } catch (e) { /* ours below */ } }
                    v.src = 'car'; v.carPath = track.cover; v.carMtime = st.mtime.getTime(); v.album = albumNow; v.artist = artistNow;
                    if (f && !provisional) this._save(f, buf, true);
                    this.log.info('artwork: from the car in ' + (Date.now() - t0) + ' ms');
                    return v;
                }
            } catch (e) { if (i === lastTry && e.code !== 'STALE') this.log.info('artwork: the car\'s file ' + (e.code || e.message)); }
            await new Promise((ok) => setTimeout(ok, CAR_POLL_MS));
        }
        return null;
    }

    _save(f, buf, fromCar, albumMatch) {
        // in the background (Dec 22: written on the spot during the song change, on a busy disk it held the animation).
        // The marks: the car's own picture, or iTunes' for this exact album, so a later play, read back from the disk, can
        // still trust it (opts.trustReady). The old ones go before the new picture is in place, the new ones come after
        const fs = require('fs'), tmp = f + '.' + process.pid + '.tmp', none = () => {};
        // (one after another: two at once could end in the other order, and a cover let go come back)
        this._saving = (this._saving || Promise.resolve()).then(() => new Promise((ok) => {
            fs.unlink(f + '.car', () => fs.unlink(f + '.album', () => fs.writeFile(tmp, buf, (e) => {
                if (e) { fs.unlink(tmp, none); ok(); return; }              // quota or full disk: no cache
                fs.rename(tmp, f, (e2) => {
                    if (!e2) {
                        this._noteOwn(f, buf.length); this._trim();
                        if (fromCar) fs.writeFile(f + '.car', '', none);
                        if (albumMatch) fs.writeFile(f + '.album', '', none);
                    }
                    ok();
                });
            })));
        }));
    }

    /**
     * A kept cover (file f) as an entry, or null: the homelab's decoded copy (.rgba.z: read and unpacked off the app's
     * thread), else the JPEG itself.
     */
    async _kept(f) {
        const fs = require('fs'), n = this.opts.px, read = (p) => new Promise((ok) => fs.readFile(p, (e, b) => ok(e ? null : b)));
        const z = await read(f.replace(/\.jpg$/, '.' + n + '.rgba.z'));
        const px = z && await new Promise((ok) => require('zlib').inflate(z, (e, b) => ok(e ? null : b)));
        if (px && px.length === n * n * 4) return await this.fromPixelsLater(new Uint8Array(px.buffer, px.byteOffset, px.length));
        const b = await read(f);
        try { return b && b.length > 100 ? await this.fromJpegLater(b) : null; } catch (e) { return null; }
    }

    /** Our own decoded copies (kept till Dec 22, ~0.4 MB a song: the 5 MB held a dozen songs): let go, once. */
    _dropOwnRaw() {
        if (!this.opts.dir) return;
        const fs = require('fs'), path = require('path'), L = this._ownList(), old = L.filter((x) => /\.rgba\.z$/.test(x.n));
        if (!old.length) return;
        this._own = L.filter((x) => !/\.rgba\.z$/.test(x.n)); this._ownDirty = true;
        old.forEach((x) => fs.unlink(path.join(this.opts.dir, x.n), () => {}));
    }

    /**
     * Our own files in the covers folder kept under OWN_MAX (the app's disk quota; see OWN_MAX), newest kept; the
     * homelab's files (another owner) are never touched. Old uncompressed .rgba files (0.16.x) always go.
     */
    /**
     * Our own files in the covers folder: a list kept beside them (.own.json: name, bytes, when), so trimming never
     * lists or stats the folder (Dec 20: the homelab pack fills it with thousands of files; the once-a-minute scan
     * froze the app 4.5-4.9 s on the car, and it took the pack's files for ours, as they're the app's user's, and
     * deleted them past 5 MB). Files from before the list aren't ours to count: they stay.
     */
    _ownList() {
        if (this._own) return this._own;
        try { this._own = JSON.parse(require('fs').readFileSync(require('path').join(this.opts.dir, '.own.json'), 'utf8')); } catch (e) { this._own = []; }
        if (!Array.isArray(this._own)) this._own = [];
        return this._own;
    }
    _noteOwn(f, bytes) {
        if (!this.opts.dir) return;
        const L = this._ownList(), n = require('path').basename(f), i = L.findIndex((x) => x.n === n);
        if (i >= 0) L.splice(i, 1);
        L.push({ n: n, b: bytes, t: Date.now() });
        this._ownDirty = true;
    }
    _trim() {
        // at most once a minute, and never the folder: only our own list, the deletes and the list's write in the background
        if (!this.opts.dir || this._trimming || Date.now() - (this._trimAt || 0) < 60000) return;
        this._trimAt = Date.now();
        const fs = require('fs'), path = require('path'), max = this.opts.ownMax || OWN_MAX, L = this._ownList();
        let sum = 0, cut = -1;
        for (let i = L.length - 1; i >= 0; i--) { sum += L[i].b || 0; if (sum > max) { cut = i; break; } }
        const gone = cut >= 0 ? L.splice(0, cut + 1) : [];
        if (!gone.length && !this._ownDirty) return;
        this._trimming = true; this._ownDirty = false;
        let freed = 0;
        gone.forEach((x) => { freed += x.b || 0; fs.unlink(path.join(this.opts.dir, x.n), () => {}); });
        fs.writeFile(path.join(this.opts.dir, '.own.json'), JSON.stringify(L), () => { this._trimming = false; });
        if (freed) this.log.info('artwork: let go of ' + Math.round(freed / 1024) + ' KB of old covers (own files kept under ' + Math.round(max / 1e6) + ' MB)');
    }

    /** opts.quickOnly: true, or a function (ETA Bar: while the cluster draws its covers itself, Dec 15). */
    _quickOnly() { const q = this.opts.quickOnly; return typeof q === 'function' ? !!q() : !!q; }

    /**
     * As fromJpeg / fromPixels, a step at a time, letting the screen draw between them (Dec 22, the car simulator's profile:
     * a new cover's decode, backdrops and blobs in one go held the car's one thread for 0.4-0.7 s, mid-animation).
     */
    async fromJpegLater(buf) {
        const t0 = Date.now(), n = this.opts.px, sq = PX.cover(buf, n, Math.round(n * ART_R));
        if (!sq) return this.fromJpeg(buf);
        const t1 = Date.now(), e = await this.fromPixelsLater(sq.px, sq.avg);
        this.log.info('artwork timing: wasm, jpeg ' + Math.round(buf.length / 1024) + ' KB ' + sq.width + 'x' + sq.height + ', cover ' + (t1 - t0) + ' ms' + (this.opts.blur ? ', page ready ' + (Date.now() - t1) + ' ms later' : ''));
        return e;
    }
    async fromPixelsLater(px, avg) {
        if (!this.opts.blur || !PX.ready()) return this.fromPixels(px, avg);
        const n = this.opts.px, breath = () => new Promise((ok) => setTimeout(ok, 3));
        await breath();
        const bd = PX.backdrops(px, n, BG_W, BG_H, BLUR, SATURATE, DIM);
        await breath();
        const fade = fadeOf(), bl = PX.blobs(px, n, BLOB_PX, BLOB_N, SATURATE * 1.15, DIM * 1.25, fade);
        await breath();
        return this.fromPixels(px, avg, bd, bl);
    }

    /** The entry made from JPEG bytes. lowRes: made from block averages (quickOnly, and no WebAssembly). */
    fromJpeg(buf) {
        const t0 = Date.now(), n = this.opts.px, r = Math.round(n * ART_R);
        let sq = PX.cover(buf, n, r), how = 'wasm', dc = false, im = sq;
        if (!sq) {
            dc = this._quickOnly(); how = 'js';
            im = this.decode(buf, { useTArray: true, formatAsRGBA: true, dcOnly: dc, maxResolutionInMP: 4, maxMemoryUsageInMB: 48 });
            sq = squareResample(im.data, im.width, im.height, n, r);
        }
        const t1 = Date.now(), e = this.fromPixels(sq.px, sq.avg);
        if (dc) e.lowRes = true;
        this.log.info('artwork timing: ' + how + ', jpeg ' + Math.round(buf.length / 1024) + ' KB ' + im.width + 'x' + im.height + ', cover ' + (t1 - t0) + ' ms' + (this.opts.blur ? ', page ' + (Date.now() - t1) + ' ms' : ''));
        return e;
    }

    /** The entry made from the cover's pixels (opts.px square, RGBA): the cover, its page's backdrops and colour blobs. */
    fromPixels(px, avg, bd0, bl0) {
        const n = this.opts.px;
        if (!avg) { let r = 0, g = 0, b = 0, k = 0; for (let i = 0; i < px.length; i += 64) { r += px[i]; g += px[i + 1]; b += px[i + 2]; k++; } avg = [r / k, g / k, b / k].map(Math.round); }
        const e = { state: 'ready', at: Date.now(), cover: px, n: n, tint: avg, look: lookOf(px, n) };
        if (this.opts.blur) {
            const bd = bd0 || PX.backdrops(px, n, BG_W, BG_H, BLUR, SATURATE, DIM) || backdrops(px, n, BG_W, BG_H);
            e.blur = bd[0]; e.blur2 = bd[1];
            e.blobs = bl0 || PX.blobs(px, n, BLOB_PX, BLOB_N, SATURATE * 1.15, DIM * 1.25, fadeOf()) || blobs(px, n);
        }
        return e;
    }
}

module.exports = { Artwork, pick, sized, sameLook, lookOf, squareResample, backdrop, backdrops, blobs, ART_PX, BG_W, BG_H, BLOB_PX, BLOB_N };
