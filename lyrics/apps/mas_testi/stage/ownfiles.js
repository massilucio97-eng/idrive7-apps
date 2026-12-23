'use strict';
/**
 * The app's own files in its lyrics folder, kept under a budget (Dec 20: Car Lyrics hit the head unit's disk quota,
 * error -122, 04:00-04:06 UTC; lyrics, translations and word times rewrite pack files as the app's own, uncapped).
 *
 * The head unit gives each app user a hard quota (14.6 MB) for the files it writes itself; the homelab's pushed files
 * belong to another user and don't count. Covers have their own cap (artwork.js OWN_MAX 5 MB); this caps the lyrics
 * folder's own files the same way:
 *  - a list of our files beside them (.own.json: name, bytes, when): trimming never lists the folder (a synchronous
 *    scan of the pack's thousands of files froze the app 4.5-4.9 s)
 *  - oldest first, never the playing song's file (keep()), and never a file that isn't ours any more (the homelab
 *    pushed a newer copy over it: another owner, checked with stat before each delete)
 *  - a write that fails on the quota: trim now and try once more
 *  - once: the files we rewrote before this list existed are found in the background, a few stats at a time
 */
const fs = require('fs'), path = require('path');

const LIST = '.own.json';
const BUDGET = 5e6;              // with the covers' 5 MB: ~10 MB of the 14.6 MB quota, room for screen pictures and settings
const TRIM_EVERY_MS = 60000;
const SCAN_BATCH = 25;           // stats per turn of the event loop while finding the older files

const quotaError = (e) => !!e && (e.code === 'EDQUOT' || e.errno === -122 || e.errno === 122 || /-122\b|EDQUOT/.test(String(e.message || '')));

class OwnFiles {
    /** dir: the lyrics folder; opts { budget, keep: () => [names never removed], uid (tests) }. */
    constructor(dir, log, opts) {
        this.dir = dir; this.log = log || { info() {}, warn() {} };
        this.opts = opts || {};
        this.budget = this.opts.budget || BUDGET;
        this.uid = this.opts.uid !== undefined ? this.opts.uid : (process.getuid ? process.getuid() : null);
        this._data = null; this._dirty = false; this._trimAt = 0; this._busy = false;
    }

    _load() {
        if (this._data) return this._data;
        try { this._data = JSON.parse(fs.readFileSync(path.join(this.dir, LIST), 'utf8')); } catch (e) { this._data = null; }
        if (!this._data || !Array.isArray(this._data.files)) this._data = { v: 1, scanned: false, files: [] };
        return this._data;
    }
    list() { return this._load().files; }
    total() { return this.list().reduce((a, x) => a + (x.b || 0), 0); }

    note(file, bytes) {
        const L = this.list(), n = path.basename(file), i = L.findIndex((x) => x.n === n);
        if (i >= 0) L.splice(i, 1);
        L.push({ n: n, b: bytes, t: Date.now() });
        this._dirty = true;
    }

    /**
     * Writes data to file as ours (a temporary file renamed over it: works over the homelab's read-only copy too) and
     * notes it; on the quota error, trims now and tries once more. Throws what the second try throws.
     */
    write(file, data) {
        const go = () => { fs.writeFileSync(file + '.tmp', data); fs.renameSync(file + '.tmp', file); };
        try { go(); }
        catch (e) {
            try { fs.unlinkSync(file + '.tmp'); } catch (e2) { /* none */ }
            if (!quotaError(e)) throw e;
            const freed = this.trimNow(Buffer.byteLength(data) * 4 + 256 * 1024);
            this.log.warn('lyrics files: disk quota full (-122): let go of ' + Math.round(freed / 1024) + ' KB of our oldest, trying again');
            go();
        }
        this.note(file, Buffer.byteLength(data));
        this.trim();
    }

    _keepSet() { try { return new Set((this.opts.keep && this.opts.keep()) || []); } catch (e) { return new Set(); } }
    _ours(n) {
        // (a file the homelab pushed over ours since: its owner now, never deleted)
        if (this.uid === null) return true;
        try { return fs.statSync(path.join(this.dir, n)).uid === this.uid; } catch (e) { return false; }
    }

    /** The oldest to let go of to get under max (bytes), skipping kept ones: [entries]. Takes them off the list. */
    _pick(max) {
        const L = this.list(), keep = this._keepSet();
        let sum = this.total();
        const out = [];
        for (let i = 0; i < L.length && sum > max;) {
            const x = L[i];
            if (keep.has(x.n)) { i++; continue; }
            L.splice(i, 1); sum -= x.b || 0; out.push(x);
        }
        if (out.length) this._dirty = true;
        return out;
    }

    /** In the background, at most once a minute: down to the budget. */
    trim() {
        if (this._busy || Date.now() - this._trimAt < TRIM_EVERY_MS) return;
        this._trimAt = Date.now();
        const gone = this._pick(this.budget);
        if (!gone.length && !this._dirty) return;
        this._busy = true;
        let freed = 0, left = gone.length;
        const done = () => {
            this._dirty = false;
            fs.writeFile(path.join(this.dir, LIST), JSON.stringify(this._data), () => { this._busy = false; });
            if (freed) this.log.info('lyrics files: let go of ' + Math.round(freed / 1024) + ' KB of our oldest (own files kept under ' + (this.budget / 1e6) + ' MB)');
        };
        if (!left) return done();
        gone.forEach((x) => {
            fs.stat(path.join(this.dir, x.n), (e, st) => {
                const ours = !e && (this.uid === null || st.uid === this.uid);
                if (!ours) { if (--left === 0) done(); return; }
                fs.unlink(path.join(this.dir, x.n), (e2) => { if (!e2) freed += x.b || 0; if (--left === 0) done(); });
            });
        });
    }

    /** Now (the quota is full): our oldest, at least `need` bytes or down to the budget, whichever frees more. Returns bytes freed. */
    trimNow(need) {
        const max = Math.max(0, Math.min(this.budget, this.total() - (need || 0)));
        let freed = 0;
        this._pick(max).forEach((x) => {
            if (!this._ours(x.n)) return;
            try { fs.unlinkSync(path.join(this.dir, x.n)); freed += x.b || 0; } catch (e) { /* gone */ }
        });
        try { fs.writeFileSync(path.join(this.dir, LIST), JSON.stringify(this._data)); this._dirty = false; } catch (e) { /* full: next time */ }
        this._trimAt = Date.now();
        return freed;
    }

    /**
     * Once: our files from before this list (rewritten pack files, LRCLIB lyrics) found in the background, SCAN_BATCH
     * stats per turn, oldest first into the list; then trimmed to the budget. cb(found, bytes) when done (tests).
     */
    scanOnce(cb) {
        const D = this._load();
        if (D.scanned || this.uid === null || this._scanning) { if (cb) cb(0, 0); return; }
        this._scanning = true;
        fs.readdir(this.dir, (err, names) => {
            if (err) { this._scanning = false; if (cb) cb(0, 0); return; }
            const known = new Set(D.files.map((x) => x.n)), found = [];
            const todo = names.filter((n) => n.endsWith('.json') && n !== LIST && !known.has(n));
            let i = 0;
            const step = () => {
                const batch = todo.slice(i, i + SCAN_BATCH); i += SCAN_BATCH;
                let left = batch.length;
                if (!left) return finish();
                batch.forEach((n) => fs.stat(path.join(this.dir, n), (e, st) => {
                    if (!e && st.uid === this.uid) found.push({ n: n, b: st.size, t: st.mtimeMs });
                    if (--left === 0) setImmediate(step);
                }));
            };
            const finish = () => {
                found.sort((a, b) => a.t - b.t);
                D.files = found.concat(D.files); D.scanned = true; this._dirty = true; this._scanning = false;
                const bytes = found.reduce((a, x) => a + x.b, 0);
                this.log.info('lyrics files: found ' + found.length + ' of our own from before the list (' + Math.round(bytes / 1024) + ' KB), ' + (names.length - found.length) + ' others (the homelab\'s)');
                this._trimAt = 0; this.trim();
                if (cb) cb(found.length, bytes);
            };
            step();
        });
    }
}

module.exports = { OwnFiles, quotaError, BUDGET };
