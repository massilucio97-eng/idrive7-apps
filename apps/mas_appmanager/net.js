'use strict';
/**
 * net.js - the export to the phone: one text file PUT to a private ntfy.sh topic, through the Store's internet
 * uplink (mgu-uplink; kit/uplink.js resolves the host through the lease's DNS servers). Only ntfy.sh is reached.
 *
 *   const net = require('./net').client(dataDir);
 *   await net.put('/<topic>', text, { title, filename });   // -> HTTP status
 *
 * The topic: Carburante's (its ponte.json, when this app may read it), else one made here once (<data>/ponte.json,
 * never in the repository) and shown on the screen.
 *
 * Node 8: no ?., ?? or object spread.
 */
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const uplink = require('./kit/uplink');

function client(dataDir) {
    const lookupFor = uplink.resolver();
    function put(pathname, body, query) {
        return new Promise((resolve, reject) => {
            const data = Buffer.from(body, 'utf8');
            const q = Object.keys(query || {}).map((k) => encodeURIComponent(k) + '=' + encodeURIComponent(query[k])).join('&');
            const opts = { method: 'PUT', host: 'ntfy.sh', port: 443, path: pathname + (q ? '?' + q : ''), timeout: 60000,
                headers: { 'User-Agent': 'mas_appmanager (iDrive 7)', 'Content-Length': data.length } };
            const lookup = lookupFor(uplink.lease(dataDir));
            if (lookup) opts.lookup = lookup;
            const ca = uplink.trustedCa(dataDir);
            if (ca) opts.ca = ca;
            const req = https.request(opts, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); res.on('error', reject); });
            req.on('timeout', () => { req.abort(); reject(new Error('ntfy.sh non risponde')); });
            req.on('error', reject);
            req.end(data);
        });
    }
    return { put: put, online() { return !!uplink.lease(dataDir); } };
}

const B32 = 'abcdefghijklmnopqrstuvwxyz234567';
/** { topic, from: 'carburante' | 'qui' } */
function topic(dataDir, carburanteUid) {
    // Carburante (0.14.6+) leaves its channel here for our other apps
    try {
        const j = JSON.parse(fs.readFileSync('/tmp/mas_ponte.json', 'utf8'));
        if (j && /^[a-z0-9-]{20,64}$/.test(j.topic)) return { topic: j.topic, from: 'carburante' };
    } catch (e) { /* Carburante not started yet, or older */ }
    if (carburanteUid) {
        try {
            const j = JSON.parse(fs.readFileSync('/var/opt/public/oap/oap_' + carburanteUid + '/data/ponte.json', 'utf8'));
            if (j && /^[a-z0-9-]{20,64}$/.test(j.topic)) return { topic: j.topic, from: 'carburante' };
        } catch (e) { /* not readable from here */ }
    }
    const file = path.join(dataDir, 'ponte.json');
    try { const j = JSON.parse(fs.readFileSync(file, 'utf8')); if (j && /^[a-z0-9-]{20,64}$/.test(j.topic)) return { topic: j.topic, from: 'qui' }; } catch (e) { /* make one */ }
    const bytes = crypto.randomBytes(20);
    let id = '';
    for (let i = 0; i < 20; i++) id += B32[bytes[i] & 31];
    const j = { topic: 'auto-' + id };
    try { fs.writeFileSync(file, JSON.stringify(j)); } catch (e) { /* a new one next start */ }
    return { topic: j.topic, from: 'qui' };
}

/** The disk an app's folder takes (blocks), or null when this app may not read it. */
function diskKB(uid) {
    const root = '/var/opt/public/oap/oap_' + uid;
    let n = 0, ok = false;
    const walk = (d, depth) => {
        let names;
        try { names = fs.readdirSync(d); ok = true; } catch (e) { return; }
        names.forEach((f) => {
            const p = path.join(d, f);
            try { const st = fs.lstatSync(p); n += st.blocks != null ? st.blocks * 512 : st.size; if (st.isDirectory() && depth < 8) walk(p, depth + 1); } catch (e) { /* gone */ }
        });
    };
    walk(root, 0);
    return ok ? Math.round(n / 1024) : null;
}

module.exports = { client, topic, diskKB };
