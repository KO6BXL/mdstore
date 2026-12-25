'use strict';
// Local file browser. Every disc operation runs the CLI as a child process, one at a time.
const http = require('http'), fs = require('fs'), os = require('os'), path = require('path'), crypto = require('crypto');
const { spawn } = require('child_process');
const { pipeline } = require('stream/promises');
const codec = require('./codec.cjs');
const CLI = path.join(__dirname, '..', 'mdstore.cjs');
const MAX_UPLOAD = 400e6; // more than any disc, even for compressible files

exports.start = function start({ port, open }) {
    const token = crypto.randomBytes(18).toString('base64url');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mdstore-'));
    const jobs = [], clients = new Set(), downloads = new Map();
    const previews = new Map(); // file name -> job that reads it, valid until the disc may have changed
    let list = null, nextId = 1, running = false, idleTimer, child = null, uploads = 0;

    const send = (res, o) => res.write(`data: ${JSON.stringify(o)}\n\n`);
    const view = j => ({ id: j.id, label: j.label, state: j.state, phase: j.phase, done: j.done, total: j.total, eta: j.eta, message: j.message, note: j.note, download: j.download, preview: j.preview });
    const broadcast = () => { const s = { list, jobs: jobs.map(view) }; clients.forEach(c => send(c, s)); };

    function add(label, args, extra = {}) {
        const j = { id: nextId++, label, args, state: 'waiting', ...extra };
        if (j.changes || j.lists) previews.clear();
        jobs.push(j); broadcast(); pump(); return j;
    }
    function run(j, args) {
        return new Promise(resolve => {
            let buf = '', err = null, saved = null;
            // Own process group: Ctrl+C in the terminal must not cut a write short.
            child = spawn(process.execPath, [CLI, '--json', ...args], { stdio: ['ignore', 'pipe', 'inherit'], detached: true });
            child.stdout.setEncoding('utf8');
            child.stdout.on('data', d => {
                buf += d; const lines = buf.split('\n'); buf = lines.pop();
                for (const l of lines) {
                    let e; try { e = JSON.parse(l); } catch { continue; }
                    if (!e || typeof e !== 'object') continue;
                    if (e.event === 'progress') Object.assign(j, { phase: e.phase, done: e.done, total: e.total, eta: e.eta });
                    if (e.event === 'repaired') j.note = `Repaired ${e.blocks} damaged blocks`;
                    if (e.event === 'list') list = e;
                    if (e.event === 'saved') saved = e;
                    if (e.event === 'error') err = e.message;
                }
                broadcast();
            });
            child.on('error', e => { err = e.message; });
            child.on('close', code => { child = null; resolve({ err: err || (code ? 'The operation stopped unexpectedly' : null), saved }); });
        });
    }
    async function pump() {
        if (running) return;
        running = true;
        for (let j; (j = jobs.find(x => x.state === 'waiting'));) {
            j.state = 'running'; broadcast();
            const { err, saved } = await run(j, j.args);
            if (j.cleanup) fs.rmSync(j.cleanup, { recursive: true, force: true });
            if (saved) { const id = crypto.randomBytes(9).toString('base64url'); j[j.previews ? 'preview' : 'download'] = id; downloads.set(id, saved.path); }
            Object.assign(j, { state: err ? 'failed' : 'done', message: err, done: undefined, total: undefined, eta: undefined });
            // Relist once the queue has drained of changes.
            if (j.changes && !jobs.some(x => x.state === 'waiting' && (x.changes || x.lists))) {
                const r = await run({}, ['ls']); if (r.err) list = null;
            }
            if (j.lists && err) list = null;
            const finished = jobs.filter(x => ['done', 'failed'].includes(x.state));
            if (finished.length > 30) jobs.splice(jobs.indexOf(finished[0]), 1);
            broadcast();
        }
        running = false; checkIdle();
    }
    const refresh = () => jobs.some(j => j.lists && j.state === 'waiting') ? null : add('Reading the disc', ['ls'], { lists: true });

    function quit() { fs.rmSync(tmp, { recursive: true, force: true }); process.exit(0); }
    function checkIdle() { // closing the browser tab ends the app
        clearTimeout(idleTimer);
        if (!clients.size) idleTimer = setTimeout(() => { if (!clients.size && !running && !uploads) quit(); }, 20000);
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
        get: b => add(`Copy ${str(b.name)} to this computer`, ['get', '-o', fs.mkdtempSync(path.join(tmp, 'd-')), '--', str(b.name)]),
        // Reading is slow, so looking at the same file again reuses the first read.
        preview: b => {
            const name = str(b.name), old = previews.get(name);
            if (old && old.state !== 'failed') return old;
            const j = add(`Preview ${name}`, ['get', '-o', fs.mkdtempSync(path.join(tmp, 'd-')), '--', name], { previews: true });
            previews.set(name, j); return j;
        },
        verify: b => add(`Check ${str(b.name)}`, ['verify', '--', str(b.name)]),
        mv: b => add(`Move ${str(b.from)} to ${str(b.to)}`, ['mv', '--', str(b.from), str(b.to)], { changes: true }),
        rm: b => add(`Delete ${str(b.name)}`, ['rm', '--', str(b.name)], { changes: true }),
        rmTrack: b => add(`Delete track ${Number(b.index) + 1}`, ['rm', `--expect=${str(b.title)}`, '--', `#${Number(b.index) + 1}`], { changes: true }),
        format: () => add('Erase the disc', ['format', '--yes'], { changes: true }),
        cancel: b => { const j = jobs.find(x => x.id === b.id && x.state === 'waiting'); if (j) { if (j.cleanup) fs.rmSync(j.cleanup, { recursive: true, force: true }); jobs.splice(jobs.indexOf(j), 1); j.state = 'failed'; broadcast(); } },
        clear: () => { for (let i = jobs.length; i--;) if (['done', 'failed'].includes(jobs[i].state)) jobs.splice(i, 1); broadcast(); },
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
                clients.add(res); clearTimeout(idleTimer); send(res, { list, jobs: jobs.map(view) });
                req.on('close', () => { clients.delete(res); checkIdle(); });
                return;
            }
            if (req.method === 'GET' && url.pathname === '/download') {
                const f = downloads.get(url.searchParams.get('id')); if (!f) return reply(404, 'Not found', 'text/plain');
                res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': fs.statSync(f).size, 'X-Content-Type-Options': 'nosniff',
                    'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(path.basename(f)).replace(/['()*]/g, c => '%' + c.charCodeAt(0).toString(16))}` });
                return void await pipeline(fs.createReadStream(f), res);
            }
            if (req.method !== 'POST') return reply(404, '{}');
            if (url.pathname === '/upload') {
                const name = codec.cleanPath(url.searchParams.get('name') || '');
                if (Number(req.headers['content-length']) > MAX_UPLOAD) return reply(413, JSON.stringify({ error: 'That file is too big for a MiniDisc' }));
                const dir = fs.mkdtempSync(path.join(tmp, 'u-')), f = path.join(dir, 'file');
                uploads++;
                try { await pipeline(req, fs.createWriteStream(f)); } catch (e) { fs.rmSync(dir, { recursive: true, force: true }); throw e; } finally { uploads--; }
                const m = Number(url.searchParams.get('mtime')); if (m > 0) fs.utimesSync(f, new Date(), new Date(m));
                const flags = ['verify', 'force', 'compress'].filter(x => url.searchParams.get(x) === '1').map(x => '--' + x);
                add(`Write ${name}`, ['put', `--name=${name}`, ...flags, '--', f], { changes: true, cleanup: dir });
                return reply(200, '{}');
            }
            const act = url.pathname.slice(1);
            if (!Object.hasOwn(actions, act)) return reply(404, '{}');
            let body = ''; for await (const c of req) { body += c; if (body.length > 1e5) throw new Error('Request too large'); }
            const j = actions[act](JSON.parse(body || '{}'));
            reply(200, JSON.stringify(j ? { job: view(j) } : {}));
        } catch (e) { if (!res.headersSent) reply(400, JSON.stringify({ error: e.message })); else res.destroy(); }
    });
    server.requestTimeout = 0;
    server.listen(port, '127.0.0.1', () => {
        const u = `http://127.0.0.1:${server.address().port}/?t=${token}`;
        console.log(`MiniDisc file browser: ${u}\nClose the tab or press Ctrl+C to quit.`);
        refresh();
        if (open) spawn('xdg-open', [u], { stdio: 'ignore', detached: true }).on('error', () => console.log('Open the address above in your browser.')).unref();
        idleTimer = setTimeout(checkIdle, 60000);
    });
    server.on('error', e => { console.error(`Error: ${e.message}`); fs.rmSync(tmp, { recursive: true, force: true }); process.exit(1); });
};
