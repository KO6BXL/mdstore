'use strict';
// Local file browser. Every disc operation runs the CLI as a child process, one at a time.
const http = require('http'), fs = require('fs'), os = require('os'), path = require('path'), crypto = require('crypto');
const { spawn } = require('child_process');
const { pipeline } = require('stream/promises');
const codec = require('./codec.cjs'), zip = require('./zip.cjs');
const CLI = path.join(__dirname, '..', 'mdstore.cjs');
const RETRY = Number(process.env.MDSTORE_RETRY || 5) * 1000; // how often to look for a player that went away
const TRIES = 3; // for one file
const MAX_UPLOAD = 400e6; // more than any disc, even for compressible files

exports.start = function start({ port, open }) {
    const token = crypto.randomBytes(18).toString('base64url');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mdstore-'));
    const jobs = [], clients = new Set(), downloads = new Map();
    const bundles = new Map(); // being sent by the page: id -> { dir, root, name, bytes }
    const previews = new Map(); // file name -> job that reads it, valid until the disc may have changed
    let list = null, nextId = 1, running = false, idleTimer = null, child = null, uploads = 0;
    let known = null;   // the last listing, kept when the player goes away
    let stale = false;  // a failed change may have left the disc different from the list
    // Set when a write failed because of the player. Changes wait until the same disc is back.
    let hold = null, holdTimer;

    const send = (res, o) => res.write(`data: ${JSON.stringify(o)}\n\n`);
    const view = j => ({ id: j.id, label: j.label, state: j.state, phase: j.phase, done: j.done, total: j.total, eta: j.eta, message: j.message, note: j.note, download: j.download, preview: j.preview,
        ...(j.state === 'failed' && j.upload && { retry: true, name: j.upload.name, clash: onDisc(list, j.upload.name) }) });
    const snapshot = () => ({ list, jobs: jobs.map(view), hold: hold && { message: hold.message, otherDisc: hold.otherDisc } });
    const broadcast = () => { const s = snapshot(); clients.forEach(c => send(c, s)); };

    const onDisc = (l, name) => { const n = codec.toTitleName(name); return !!l?.files.some(f => f.data && f.name === n); };
    const waiting = j => j.state === 'waiting' && j.changes;
    function drop(j) {
        if (j.upload) fs.rmSync(j.upload.dir, { recursive: true, force: true });
        jobs.splice(jobs.indexOf(j), 1);
    }

    function add(label, args, extra = {}) {
        const j = { id: nextId++, label, args, state: 'waiting', ...extra };
        if (j.changes || j.lists) previews.clear();
        jobs.push(j); broadcast(); pump(); return j;
    }
    function run(j, args, timeout) {
        return new Promise(resolve => {
            let buf = '', err = null, code = null, saved = null;
            // Own process group: Ctrl+C in the terminal must not cut a write short.
            child = spawn(process.execPath, [CLI, '--json', ...args], { stdio: ['ignore', 'pipe', 'inherit'], detached: true, timeout, killSignal: 'SIGKILL' });
            child.stdout.setEncoding('utf8');
            child.stdout.on('data', d => {
                buf += d; const lines = buf.split('\n'); buf = lines.pop();
                for (const l of lines) {
                    let e; try { e = JSON.parse(l); } catch { continue; }
                    if (!e || typeof e !== 'object') continue;
                    if (e.event === 'progress') Object.assign(j, { phase: e.phase, done: e.done, total: e.total, eta: e.eta });
                    if (e.event === 'repaired') j.note = `Repaired ${e.blocks} damaged blocks`;
                    if (e.event === 'list') list = known = e;
                    if (e.event === 'saved') saved = e;
                    if (e.event === 'error') { err = e.message; code = e.code; }
                }
                broadcast();
            });
            child.on('error', e => { err = e.message; });
            child.on('close', status => {
                child = null;
                if (!err && status !== 0) { err = 'The operation stopped unexpectedly'; code = 'player'; }
                resolve({ err, code, saved });
            });
        });
    }
    async function pump() {
        if (running) return;
        running = true;
        for (;;) {
            if (hold && !jobs.some(waiting)) { hold = null; broadcast(); }
            const j = jobs.find(x => x.state === 'waiting' && !(hold && x.changes));
            if (!j) {
                if (!hold?.due) break;
                await look(); continue;
            }
            j.state = 'running'; j.message = undefined; broadcast();
            const u = j.upload;
            const { err, code, saved } = await run(j, u ? ['put', `--name=${u.name}`, ...u.flags, '--', u.file] : j.args);
            if (u && code === 'player' && !stopping && ++u.tries < TRIES) {
                Object.assign(j, { state: 'waiting', done: undefined, total: undefined, eta: undefined });
                hold = { job: j, before: known, message: err, otherDisc: false, due: true };
                broadcast(); continue;
            }
            if (u && !err) fs.rmSync(u.dir, { recursive: true, force: true }); // kept after a failure, for another try
            if (saved) { const id = crypto.randomBytes(9).toString('base64url'); j[j.previews ? 'preview' : 'download'] = id; downloads.set(id, saved.path); }
            Object.assign(j, { state: err ? 'failed' : 'done', message: err, done: undefined, total: undefined, eta: undefined });
            // Changes report the new list themselves, unless they fail.
            if (j.changes && err) stale = true;
            if (stale && !jobs.some(x => x.state === 'waiting' && (x.changes || x.lists))) {
                stale = false;
                const r = await run({}, ['ls']); if (r.err) list = null;
            }
            if (j.lists) { if (err) list = null; else { stale = false; if (hold) settle(); } }
            const finished = jobs.filter(x => ['done', 'failed'].includes(x.state) && !(x.state === 'failed' && x.upload));
            if (finished.length > 30) drop(finished[0]);
            broadcast();
        }
        running = false; checkIdle();
    }
    /** Checks whether the player is back, and if not, plans the next check. */
    async function look() {
        clearTimeout(holdTimer); hold.due = false;
        const r = await run({}, ['ls'], 120000);
        if (!hold) return;
        if (!r.err) settle();
        else { hold.message = r.err; const h = hold; holdTimer = setTimeout(() => { if (hold === h) { h.due = true; pump(); } }, RETRY); }
        broadcast();
    }
    /** The player answers again: carry on if it still holds the same disc, otherwise ask. */
    function settle() {
        const { job, before } = hold, name = codec.toTitleName(job.upload.name), key = f => JSON.stringify([f.title, f.seconds]);
        const now = new Set(list.files.map(key));
        // The failed write may have added its file or a part of it, or removed the copy it replaces. Nothing else may differ.
        hold.otherDisc = !!before && (list.files.length > before.files.length + 1 || before.files.some(f => f.name !== name && !now.has(key(f))));
        if (hold.otherDisc) return;
        // A copy that was not there before came from the failed try, so it may be replaced.
        if (before && !onDisc(before, name) && onDisc(list, name)) job.upload.flags.add('--force');
        hold = null;
    }
    const refresh = () => jobs.some(j => j.lists && j.state === 'waiting') ? null : add('Reading the disc', ['ls'], { lists: true });

    function quit() { fs.rmSync(tmp, { recursive: true, force: true }); process.exit(0); }
    function checkIdle() { // closing the browser tab ends the app
        if (clients.size || idleTimer) return;
        idleTimer = setTimeout(() => { idleTimer = null; if (!clients.size && (!running || hold) && !uploads) quit(); }, 20000);
    }
    let stopping = false;
    for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => {
        if (!child || stopping) quit();
        stopping = true;
        console.log('\nFinishing the current disc operation first. Press Ctrl+C again to force quit.');
        jobs.forEach(j => { if (j.state === 'waiting') j.state = 'failed'; });
        child.on('close', quit);
    });

    const actions = {
        refresh,
        // --raw: a bundle is kept as one .zip here, and files are taken out of it when asked for.
        get: b => add(`Copy ${str(b.name)} to this computer`, ['get', '--raw', '-o', fs.mkdtempSync(path.join(tmp, 'd-')), '--', str(b.name)]),
        // Reading is slow, so looking at the same file again reuses the first read.
        preview: b => {
            const name = str(b.name), old = previews.get(name);
            if (old && old.state !== 'failed') return old;
            const j = add(`${list?.files.some(f => f.bundle && f.name === name) ? 'Open' : 'Preview'} ${name}`, ['get', '--raw', '-o', fs.mkdtempSync(path.join(tmp, 'd-')), '--', name], { previews: true });
            previews.set(name, j); return j;
        },
        verify: b => add(`Check ${str(b.name)}`, ['verify', '--', str(b.name)]),
        mv: b => add(`Move ${str(b.from)} to ${str(b.to)}`, ['--relist', 'mv', '--', str(b.from), str(b.to)], { changes: true }),
        rm: b => add(`Delete ${str(b.name)}`, ['--relist', 'rm', '--', str(b.name)], { changes: true }),
        rmTrack: b => add(`Delete track ${Number(b.index) + 1}`, ['--relist', 'rm', `--expect=${str(b.title)}`, '--', `#${Number(b.index) + 1}`], { changes: true }),
        format: () => add('Erase the disc', ['--relist', 'format', '--yes'], { changes: true }),
        cancel: b => { const j = jobs.find(x => x.id === b.id && x.state === 'waiting'); if (j) { drop(j); j.state = 'failed'; broadcast(); pump(); } },
        clear: () => { jobs.filter(j => ['done', 'failed'].includes(j.state)).forEach(drop); broadcast(); },
        // Which of these names are on the disc already? The disc simplifies names, so the page cannot tell.
        clashes: b => {
            const names = b.names.map(n => [n, codec.toTitleName(codec.cleanPath(str(n)))]);
            return { names: names.filter(([, n]) => list?.files.some(f => f.data && f.name === n)).map(([n]) => n),
                folders: names.filter(([, n]) => list?.files.some(f => f.data && f.name.startsWith(n + '/'))).map(([n]) => n) };
        },
        // A bundle is sent file by file, then written as one.
        bundle: b => {
            const name = codec.cleanPath(str(b.name)), dir = fs.mkdtempSync(path.join(tmp, 'b-')), root = path.join(dir, 'files'), id = crypto.randomBytes(9).toString('base64url');
            fs.mkdirSync(root); bundles.set(id, { dir, root, name, bytes: 0 }); return { bundle: id };
        },
        bundleDrop: b => { const x = bundles.get(b.bundle); if (x) { bundles.delete(b.bundle); fs.rmSync(x.dir, { recursive: true, force: true }); } },
        bundleDone: b => {
            const x = bundles.get(b.bundle); if (!x) throw new Error('Bad request');
            bundles.delete(b.bundle);
            const flags = new Set(['--bundle', ...['verify', 'force', 'compress'].filter(k => b[k]).map(k => '--' + k)]);
            return add(`Write ${x.name}`, null, { changes: true, upload: { name: x.name, dir: x.dir, file: x.root, flags, tries: 0 } });
        },
        retry: b => {
            const j = jobs.find(x => x.id === b.id && x.state === 'failed' && x.upload); if (!j) return;
            j.upload.tries = 0; j.upload.flags[b.replace ? 'add' : 'delete']('--force');
            j.state = 'waiting'; j.message = undefined; broadcast(); pump();
        },
        // While writing is paused:
        look: () => { if (hold) { hold.due = true; pump(); } },
        cancelChanges: () => { jobs.filter(waiting).forEach(drop); broadcast(); pump(); },
        useDisc: () => {
            if (!hold?.otherDisc) return;
            // What was asked for the other disc does not apply to this one: only add files, and replace nothing.
            for (const j of jobs.filter(waiting)) if (j.upload) j.upload.flags.delete('--force'); else Object.assign(j, { state: 'failed', message: 'Not done, as the disc was changed' });
            hold = null; broadcast(); pump();
        },
    };
    function str(s) { if (typeof s !== 'string' || (!s && s !== '')) throw new Error('Bad request'); return s; }

    const server = http.createServer(async (req, res) => {
        const reply = (code, body, type = 'application/json') => { res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' }); res.end(body); };
        try {
            const url = new URL(req.url, 'http://x');
            // The Host check and token keep other web pages away from the disc.
            const given = Buffer.from(String(req.headers['x-token'] || url.searchParams.get('t') || '')), want = Buffer.from(token);
            if (req.headers.host !== `127.0.0.1:${server.address().port}` || given.length !== want.length || !crypto.timingSafeEqual(given, want)) return reply(403, 'Open this page with: mdstore gui', 'text/plain');
            if (req.method === 'GET' && url.pathname === '/') return reply(200, fs.readFileSync(path.join(__dirname, 'gui.html')), 'text/html; charset=utf-8');
            if (req.method === 'GET' && url.pathname === '/events') {
                res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' });
                clients.add(res); clearTimeout(idleTimer); idleTimer = null; send(res, snapshot());
                req.on('close', () => { clients.delete(res); checkIdle(); });
                return;
            }
            if (req.method === 'GET' && url.pathname === '/download') {
                const f = downloads.get(url.searchParams.get('id')), inside = url.searchParams.get('entry'); if (!f) return reply(404, 'Not found', 'text/plain');
                const headers = (name, size) => ({ 'Content-Type': 'application/octet-stream', 'Content-Length': size, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
                    'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(path.basename(name)).replace(/['()*]/g, c => '%' + c.charCodeAt(0).toString(16))}` });
                if (inside !== null) {
                    const z = await fs.promises.readFile(f), e = zip.index(z).find(x => x.name === inside); if (!e) return reply(404, 'Not found', 'text/plain');
                    const data = zip.extract(z, e); res.writeHead(200, headers(e.name, data.length)); return void res.end(data);
                }
                res.writeHead(200, headers(f, fs.statSync(f).size));
                return void await pipeline(fs.createReadStream(f), res);
            }
            if (req.method !== 'POST') return reply(404, '{}');
            if (url.pathname === '/upload') {
                const name = codec.cleanPath(url.searchParams.get('name') || ''), to = url.searchParams.get('bundle'), b = to === null ? null : bundles.get(to);
                if (to !== null && !b) throw new Error('The bundle was cancelled');
                const length = Number(req.headers['content-length']);
                if (b) b.bytes += length;
                if ((b ? b.bytes : length) > MAX_UPLOAD) return reply(413, JSON.stringify({ error: 'That is too big for a MiniDisc' }));
                const dir = b ? null : fs.mkdtempSync(path.join(tmp, 'u-')), f = b ? path.join(b.root, name) : path.join(dir, 'file');
                uploads++;
                // wx: two names in a bundle may turn out the same once cleaned up.
                try { fs.mkdirSync(path.dirname(f), { recursive: true }); await pipeline(req, fs.createWriteStream(f, { flags: 'wx' })); } catch (e) {
                    if (dir) fs.rmSync(dir, { recursive: true, force: true });
                    throw e;
                } finally { uploads--; }
                const m = Number(url.searchParams.get('mtime')); if (m > 0) fs.utimesSync(f, new Date(), new Date(m));
                if (b) return reply(200, '{}');
                const flags = ['verify', 'force', 'compress'].filter(x => url.searchParams.get(x) === '1').map(x => '--' + x);
                add(`Write ${name}`, null, { changes: true, upload: { name, dir, file: f, flags: new Set(flags), tries: 0 } });
                return reply(200, '{}');
            }
            const act = url.pathname.slice(1);
            if (!Object.hasOwn(actions, act)) return reply(404, '{}');
            let body = ''; for await (const c of req) { body += c; if (body.length > 5e6) throw new Error('Request too large'); }
            const r = actions[act](JSON.parse(body || '{}'));
            reply(200, JSON.stringify(r?.id ? { job: view(r) } : r || {}));
        } catch (e) { if (!res.headersSent) reply(400, JSON.stringify({ error: e.message })); else res.destroy(); }
    });
    server.requestTimeout = 0;
    server.listen(port, '127.0.0.1', () => {
        const u = `http://127.0.0.1:${server.address().port}/?t=${token}`;
        console.log(`MiniDisc file browser: ${u}\nClose the tab or press Ctrl+C to quit.`);
        refresh();
        if (open) spawn('xdg-open', [u], { stdio: 'ignore', detached: true }).on('error', () => console.log('Open the address above in your browser.')).unref();
        idleTimer = setTimeout(() => { idleTimer = null; checkIdle(); }, 60000);
    });
    server.on('error', e => { console.error(`Error: ${e.message}`); fs.rmSync(tmp, { recursive: true, force: true }); process.exit(1); });
};
