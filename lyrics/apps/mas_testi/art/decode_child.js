'use strict';
/**
 * decode_child.js - Car Lyrics' cover work in a process of its own (Dec 15, Aref: on a skip the cover was blurry, then
 * "a bunch of stuff" loaded in and it stuttered). A full JPEG decode took 0.4-0.9 s of the app's one thread on the car
 * (Node 8: no worker threads), and everything on screen stopped meanwhile. Here it runs on another core.
 *
 * Asked over IPC: { id, b64 (the JPEG) | raw (a kept .rgba.z file), n (the square's side), r (corner radius, share of n),
 * dcOnly (block averages only: the quick soft picture), blur (also the page backdrops and the colour blobs) }.
 * Answers on stdout, one frame each: u32 frame length, u32 header length, the header JSON
 * { id, ok, n, avg, sizes: [bytes of each part], blobs (how many), error }, then the parts back to back: the cover
 * (n x n RGBA), and with blur: backdrop, turned backdrop, each blob. Nothing else is ever written to stdout.
 * Node 8. Never throws out.
 */
const fs = require('fs');
const zlib = require('zlib');
const ART = require('./artwork');
const decode = require('./jpeg_decoder');

function frame(head, parts) {
    const h = Buffer.from(JSON.stringify(head), 'utf8');
    const total = 4 + h.length + parts.reduce((a, p) => a + p.length, 0);
    const out = Buffer.alloc(4 + total);
    out.writeUInt32LE(total, 0);
    out.writeUInt32LE(h.length, 4);
    h.copy(out, 8);
    let o = 8 + h.length;
    parts.forEach((p) => { Buffer.from(p.buffer, p.byteOffset, p.length).copy(out, o); o += p.length; });
    process.stdout.write(out);
}

process.on('message', (m) => {
    try {
        let px, avg;
        if (m.raw) {
            px = new Uint8Array(zlib.inflateSync(fs.readFileSync(m.raw)));
            if (px.length !== m.n * m.n * 4) throw new Error('raw size');
        } else {
            const im = decode(Buffer.from(m.b64, 'base64'), { useTArray: true, formatAsRGBA: true, dcOnly: !!m.dcOnly, maxResolutionInMP: 4, maxMemoryUsageInMB: 48 });
            const sq = ART.squareResample(im.data, im.width, im.height, m.n, Math.round(m.n * m.r));
            px = sq.px; avg = sq.avg;
        }
        const parts = [px], head = { id: m.id, ok: true, n: m.n, avg: avg || null, sizes: [px.length], blobs: 0 };
        if (m.blur) {
            const bd = ART.backdrops(px, m.n, ART.BG_W, ART.BG_H), b1 = bd[0], b2 = bd[1], bl = ART.blobs(px, m.n);
            parts.push(b1, b2);
            bl.forEach((b) => parts.push(b));
            head.sizes.push(b1.length, b2.length);
            bl.forEach((b) => head.sizes.push(b.length));
            head.blobs = bl.length;
        }
        frame(head, parts);
    } catch (e) {
        frame({ id: m && m.id, ok: false, error: String(e && e.message || e).slice(0, 200) }, []);
    }
});
process.on('disconnect', () => process.exit(0));
