const test = require('node:test'), assert = require('node:assert'), fs = require('fs'), os = require('os'), path = require('path'), http = require('http'), crypto = require('crypto');
const { spawn } = require('child_process');
async function gui(t, env = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mdfake-'));
    const p = spawn(process.execPath, [path.join(__dirname, '../mdstore.cjs'), 'gui', '--no-open'], { env: { ...process.env, MDSTORE_FAKE: dir, ...env } });
    t.after(() => { p.kill(); fs.rmSync(dir, { recursive: true, force: true }); });
    const url = await new Promise(r => p.stdout.on('data', d => { const m = /http\S+/.exec(d); if (m) r(new URL(m[0])); }));
    const tok = url.searchParams.get('t'), H = { 'X-Token': tok };
    let state; const es = await fetch(`${url.origin}/events?t=${tok}`);
    (async () => { let b = ''; try { for await (const c of es.body) { b += Buffer.from(c); const l = b.split('\n\n'); b = l.pop(); for (const x of l) state = JSON.parse(x.slice(6)); } } catch {} })();
    const until = async f => { for (;;) { if (state && f(state)) return state; await new Promise(r => setTimeout(r, 30)); } };
    const idle = s => s.jobs.every(j => ['done', 'failed'].includes(j.state));
    const post = (a, b) => fetch(`${url.origin}/${a}`, { method: 'POST', headers: H, body: JSON.stringify(b) });
    const upload = (name, body, opts = {}) => fetch(`${url.origin}/upload?${new URLSearchParams({ name, ...opts })}`, { method: 'POST', headers: H, body });
    return { dir, url, tok, H, until, idle, post, upload };
}
test('GUI server: upload, move, download, delete, and refuses strangers', { timeout: 30000 }, async t => {
    const { url, tok, H, until, idle, post } = await gui(t);
    assert.equal((await fetch(url.origin + '/')).status, 403);
    assert.equal((await fetch(url.origin + '/format', { method: 'POST' })).status, 403);
    assert.equal(await new Promise(r => http.get({ host: '127.0.0.1', port: url.port, path: `/?t=${tok}`, headers: { Host: 'evil.example' } }, x => r(x.statusCode))), 403);
    const data = crypto.randomBytes(300000);
    await fetch(`${url.origin}/upload?${new URLSearchParams({ name: "docs/-it's é.bin", verify: 1, mtime: 1e12 })}`, { method: 'POST', headers: H, body: data });
    await until(s => idle(s) && s.list?.files.length === 1);
    await post('mv', { from: 'docs', to: 'papers' });
    await until(s => idle(s) && s.list.files[0]?.name === "papers/-it's e.bin");
    await post('get', { name: "papers/-it's e.bin" });
    const s = await until(s => idle(s) && s.jobs.some(j => j.download));
    const r = await fetch(`${url.origin}/download?id=${s.jobs.find(j => j.download).download}&t=${tok}`);
    assert(Buffer.from(await r.arrayBuffer()).equals(data));
    const look = async () => (await (await post('preview', { name: "papers/-it's e.bin" })).json()).job;
    const j = await look(), done = (await until(s => s.jobs.some(x => x.id === j.id && x.state === 'done'))).jobs.find(x => x.id === j.id);
    assert(done.preview && !done.download); // a preview must not start a download
    const pr = await fetch(`${url.origin}/download?id=${done.preview}&t=${tok}`);
    assert(Buffer.from(await pr.arrayBuffer()).equals(data));
    assert.equal((await look()).id, j.id); // read once
    await post('refresh', {}); assert.notEqual((await look()).id, j.id); // the disc may have changed
    await until(idle);
    const text = Buffer.from('hello minidisc\n'.repeat(40000)); // the same file with and without compression
    for (const compress of [0, 1]) await fetch(`${url.origin}/upload?${new URLSearchParams({ name: `papers/${compress}.txt`, compress })}`, { method: 'POST', headers: H, body: text });
    const sizes = (await until(s => idle(s) && s.list.files.length === 3)).list.files.slice(1);
    assert(sizes.every(f => f.size === text.length)); assert(sizes[0].stored > text.length * 0.9); assert(sizes[1].stored < text.length / 10);
    for (const kind of ['get', 'preview']) {
        const { job } = await (await post(kind, { name: 'papers/1.txt' })).json(), j = (await until(s => s.jobs.some(x => x.id === job.id && x.state === 'done'))).jobs.find(x => x.id === job.id);
        assert(Buffer.from(await (await fetch(`${url.origin}/download?id=${j.download || j.preview}&t=${tok}`)).arrayBuffer()).equals(text));
    }
    await post('rm', { name: 'papers' }); await until(s => idle(s) && s.list.files.length === 0);
    await post('rm', { name: 'nope' }); const e = await until(s => s.jobs.some(j => j.state === 'failed'));
    assert.match(e.jobs.find(j => j.state === 'failed').message, /Not on this disc/);
});

test('GUI server: writing resumes when the player comes back', { timeout: 60000 }, async t => {
    const { dir, until, idle, post, upload } = await gui(t, { MDSTORE_RETRY: '0.3', MDSTORE_FAKE_DELAY: '600' });
    const off = path.join(dir, 'unplugged'), toc = path.join(dir, 'toc.json'), unplug = () => fs.writeFileSync(off, ''), plug = () => fs.rmSync(off);
    const names = s => s.list?.files.map(f => f.name).sort().join(), tracks = () => JSON.parse(fs.readFileSync(toc)).tracks.map(x => x.title.split('*')[0]).sort().join();
    const writing = n => s => s.jobs.some(j => j.label === `Write ${n}` && j.state === 'running' && j.done > 0);
    await until(s => s.list);

    // Unplugged halfway through the first of three files. Nothing fails, and the rest is not burnt through.
    for (const n of ['a', 'b', 'c']) await upload(n, 'one ' + n);
    await until(writing('a')); unplug();
    let s = await until(s => s.hold && /No simulated player/.test(s.hold.message) && s.jobs.filter(j => j.state === 'waiting').length === 3);
    await post('refresh', {}); await until(s => s.jobs.some(j => j.label === 'Reading the disc' && j.state === 'failed')); // must not lose track of the disc
    plug(); s = await until(s => idle(s) && names(s) === 'a,b,c'); assert.equal(s.hold, null); assert(!s.jobs.some(j => j.retry));

    // Written, but the player went away before saying so: written again over that copy, not refused.
    await upload('d', 'two'); await until(writing('d'));
    const before = fs.readFileSync(toc); unplug(); await until(s => s.hold?.message);
    const half = JSON.parse(before); fs.writeFileSync(path.join(dir, 'half.bin'), 'x'); half.tracks.push({ title: 'd*3', f: 'half.bin', blocks: 14 }); fs.writeFileSync(toc, JSON.stringify(half));
    plug(); await until(s => idle(s) && names(s) === 'a,b,c,d'); assert.equal(tracks(), 'a,b,c,d');
    assert.notEqual(JSON.parse(fs.readFileSync(toc)).tracks.find(x => x.title === 'd*3').f, 'half.bin');

    // Another disc comes back. Nothing is written, deleted or replaced there without asking.
    await upload('a', 'new a', { force: 1 }); await upload('e', 'three'); await post('rm', { name: 'b' });
    await until(writing('a')); unplug(); await until(s => s.hold?.message);
    const mine = fs.readFileSync(toc), theirs = JSON.parse(mine); theirs.tracks = theirs.tracks.filter(x => /^[ab]/.test(x.title)); fs.writeFileSync(toc, JSON.stringify(theirs));
    plug(); await until(s => s.hold?.otherDisc); assert.equal(tracks(), 'a,b');
    fs.writeFileSync(toc, mine); await post('refresh', {}); // the right one again
    await until(s => idle(s) && names(s) === 'a,c,d,e');
    await post('clear', {});

    await upload('a', 'newer a', { force: 1 }); await upload('f', 'four'); await post('rm', { name: 'c' });
    await until(writing('a')); unplug(); await until(s => s.hold?.message);
    const other = JSON.parse(fs.readFileSync(toc)); other.tracks = other.tracks.filter(x => /^[ac]/.test(x.title)); fs.writeFileSync(toc, JSON.stringify(other));
    plug(); await until(s => s.hold?.otherDisc); await post('useDisc', {});
    s = await until(s => idle(s) && names(s) === 'a,c,f');
    const failed = s.jobs.filter(j => j.state === 'failed'); assert.deepEqual(failed.map(j => [j.label, !!j.retry]), [['Write a', true], ['Delete c', false]]);
    assert.match(failed[0].message, /Already on the disc/); assert(failed[0].clash);

    // A failed upload can be tried again without sending it again.
    await post('retry', { id: failed[0].id, replace: true });
    s = await until(s => idle(s) && !s.jobs.some(j => j.retry)); assert.equal(s.list.files.find(f => f.name === 'a').size, 7);
    assert.deepEqual(await (await post('clashes', { names: ['á', 'nope', 'c'] })).json(), { names: ['á', 'c'], folders: [] }); // as the disc spells them

    // Cancelling what is waiting ends the pause.
    await upload('g', 'five'); await until(writing('g')); unplug(); await until(s => s.hold?.message); await post('cancelChanges', {});
    s = await until(s => !s.hold); assert(idle(s)); plug();
});

test('GUI server: a disc without room for names refuses files at once, without pausing', { timeout: 30000 }, async t => {
    const { dir, until, idle, post, upload } = await gui(t), toc = path.join(dir, 'toc.json');
    await until(s => s.list); await upload('a', 'one'); await until(s => idle(s) && s.list.files.length === 1);
    const d = JSON.parse(fs.readFileSync(toc)); d.tracks = Array.from({ length: 21 }, (_, i) => ({ ...d.tracks[0], title: 'n'.repeat(76) + i + '*3' })); fs.writeFileSync(toc, JSON.stringify(d));
    await post('refresh', {}); const s0 = await until(s => idle(s) && s.list.files.length === 21); assert(s0.list.names < 0.05);
    await upload('x'.repeat(40), 'two'); const s = await until(s => s.jobs.some(j => j.state === 'failed'));
    assert.match(s.jobs.find(j => j.state === 'failed').message, /no room for more file names/); assert.equal(s.hold, null); assert.equal(JSON.parse(fs.readFileSync(toc)).tracks.length, 21);
});

test('GUI server: a folder as one bundle, opened file by file', { timeout: 30000 }, async t => {
    const { dir, url, tok, H, until, idle, post } = await gui(t), image = fs.readFileSync(path.join(__dirname, 'fixtures/blue-marble.jpg')), text = Buffer.from('hello '.repeat(9000));
    const json = async r => (await r).json(), done = async j => (await until(s => s.jobs.some(x => x.id === j.id && ['done', 'failed'].includes(x.state)))).jobs.find(x => x.id === j.id);
    const send = (b, name, body) => fetch(`${url.origin}/upload?${new URLSearchParams({ ...b, name, mtime: 1e12 })}`, { method: 'POST', headers: H, body });
    const load = async (id, entry) => fetch(`${url.origin}/download?${new URLSearchParams({ id, t: tok, ...(entry && { entry }) })}`);
    await until(s => s.list);
    const b = await json(post('bundle', { name: 'trip/pics' }));
    for (const [n, x] of [['blue-marble.jpg', image], ['süb/é.txt', text]]) assert.equal((await send(b, n, x)).status, 200);
    assert.equal((await send(b, 'süb/é.txt', text)).status, 400); // the same name twice
    assert.equal((await send(b, '../../up', text)).status, 200); // stays inside
    let j = await done((await json(post('bundleDone', { ...b, compress: true, verify: true }))).job); assert.equal(j.state, 'done');
    let s = await until(s => idle(s) && s.list.files.length === 1), f = s.list.files[0];
    assert.equal(f.name, 'trip/pics'); assert(f.bundle); assert(f.size < image.length + 2000); // the text shrank
    assert.deepEqual(f.entries.map(e => [e.name, e.size]).sort(), [['blue-marble.jpg', image.length], ['süb/é.txt', text.length], ['up', text.length]]);
    assert.deepEqual(await json(post('clashes', { names: ['trip/pics', 'trip', 'other'] })), { names: ['trip/pics'], folders: ['trip'] });

    // Its contents are read from the disc once, then files come out one by one.
    fs.rmSync(path.join(dir, 'bundles.json')); await post('refresh', {}); await until(s => idle(s) && s.list.files[0] && !s.list.files[0].entries);
    j = await done((await json(post('preview', { name: 'trip/pics' }))).job); assert((await until(s => s.list.files[0].entries)).list.files[0].entries.length === 3);
    const r = await load(j.preview, 'süb/é.txt'); assert(Buffer.from(await r.arrayBuffer()).equals(text)); assert.match(r.headers.get('content-disposition'), /''%C3%A9\.txt$/);
    assert(Buffer.from(await (await load(j.preview, 'blue-marble.jpg')).arrayBuffer()).equals(image)); assert.equal((await load(j.preview, 'nope')).status, 404);
    assert.equal((await json(post('preview', { name: 'trip/pics' }))).job.id, j.id);
    j = await done((await json(post('get', { name: 'trip/pics' }))).job); assert.match((await load(j.download)).headers.get('content-disposition'), /''pics\.zip$/);

    await post('mv', { from: 'trip/pics', to: 'pics' }); s = await until(s => idle(s) && s.list.files[0].name === 'pics'); assert.equal(s.list.files[0].entries.length, 3);
    const c = await json(post('bundle', { name: 'x' })); await post('bundleDrop', c); assert.equal((await send(c, 'a', text)).status, 400);
    await post('rm', { name: 'pics' }); await until(s => idle(s) && !s.list.files.length);
});
