'use strict';
/**
 * The covers' pixel work in WebAssembly (px_wasm.js, built from tools/px/px.c; 2026-12-22): JPEG decode, the square with
 * rounded corners, the blurred backdrops, Flow's colour blobs, ETA Bar's backdrop shape. Several times faster than the JavaScript it replaces on
 * the head unit's Node 8, and nothing left for the garbage collector (each JPEG's blocks filled the heap: a full
 * collection every few seconds, 60-160 ms each on the car).
 *
 * load() compiles it in the background at start (a promise); ready() says whether it can be used. Everything returns
 * null when it can't (no WebAssembly, a picture it doesn't read): artwork.js then does it in JavaScript as before.
 * The arrays returned are copies, the caller's to keep.
 */
let X = null, loading = null;
let last = null;        // the cover still in the module's memory: { px (the copy handed out), at }: its backdrops and blobs need no copy in

function load() {
    if (loading) return loading;
    loading = Promise.resolve().then(() => {
        if (typeof WebAssembly !== 'object') throw new Error('no WebAssembly');
        return WebAssembly.instantiate(Buffer.from(require('./px_wasm'), 'base64'), {});
    }).then((r) => { X = r.instance.exports; return true; });
    return loading;
}
const ready = () => !!X;
/** src copied into the module (its address, 0 when there's no room). (memory.buffer is a new one after it grows) */
function put(src) { const p = X.alloc(src.length); if (p) new Uint8Array(X.memory.buffer).set(src, p); return p; }
const take = (p, n) => new Uint8Array(X.memory.buffer, p, n).slice();

/** JPEG bytes -> { px: RGBA n x n, corners rounded by r px, avg: [r, g, b], width, height } or null. */
function cover(jpeg, n, r) {
    if (!X) return null;
    X.reset(); last = null;
    const p = put(jpeg), rgb = p && X.decode(p, jpeg.length);
    if (!rgb) return null;
    const d = new Int32Array(X.memory.buffer, X.dims(), 2), w = d[0], h = d[1];
    const out = X.square(rgb, w, h, n, r);
    if (!out) return null;
    const a = new Float32Array(X.memory.buffer, X.average(), 3);
    const px = take(out, n * n * 4);
    last = { px: px, at: out };
    return { px: px, avg: [Math.round(a[0]), Math.round(a[1]), Math.round(a[2])], width: w, height: h };
}

/** The cover's address in the module: still there from cover(), else copied in. */
function inside(px) {
    if (last && last.px === px) return last.at;
    X.reset(); last = null;
    const p = put(px);
    if (p) last = { px: px, at: p };
    return p;
}

/** The two page backdrops of a cover (RGBA n x n): [blur, blur2], w x h RGBA, or null. */
function backdrops(px, n, w, h, blur, sat, dim) {
    if (!X) return null;
    const p = inside(px), out = p && X.backdrops(p, n, w, h, blur, sat, dim), s = w * h * 4;
    return out ? [take(out, s), take(out + s, s)] : null;
}

/** Flow's colour blobs: `count` pictures, B x B RGBA; fade: their alpha (B x B bytes). null when it can't. */
function blobs(px, n, B, count, sat, dim, fade) {
    if (!X) return null;
    const p = inside(px), f = p && put(fade), out = f && X.blobs(p, n, B, count, sat, dim, f), s = B * B * 4;
    if (!out) return null;
    const all = [];
    for (let i = 0; i < count; i++) all.push(take(out + i * s, s));
    return all;
}

/** ETA Bar's backdrop shape (px.c mask): edges a Float32Array of 6 a side, o: { W, H, mw, mh, geo, safe, feather, opacity } -> alpha bytes, or null. */
function mask(edges, o) {
    if (!X) return null;
    X.reset(); last = null;
    const p = put(new Uint8Array(edges.buffer, edges.byteOffset, edges.byteLength)), g = o.geo, s = o.safe;
    const out = p && X.mask(p, edges.length / 6, o.W, o.H, o.mw, o.mh, g.u0, g.v0, g.su, g.sv, s.x, s.y, s.s, g.feather || 0, o.opacity);
    return out ? take(out, o.W * o.H) : null;
}

module.exports = { load, ready, cover, backdrops, blobs, mask };
