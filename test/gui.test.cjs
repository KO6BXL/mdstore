const test = require('node:test'), assert = require('node:assert'), fs = require('fs'), os = require('os'), path = require('path'), http = require('http'), crypto = require('crypto');
const { spawn } = require('child_process');
test('GUI server: upload, move, download, delete, and refuses strangers', { timeout: 30000 }, async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mdfake-'));
    const p = spawn(process.execPath, [path.join(__dirname, '../mdstore.cjs'), 'gui', '--no-open'], { env: { ...process.env, MDSTORE_FAKE: dir } });
    t.after(() => { p.kill(); fs.rmSync(dir, { recursive: true, force: true }); });
    const url = await new Promise(r => p.stdout.on('data', d => { const m = /http\S+/.exec(d); if (m) r(new URL(m[0])); }));
    const tok = url.searchParams.get('t'), H = { 'X-Token': tok };
    assert.equal((await fetch(url.origin + '/')).status, 403);
    assert.equal((await fetch(url.origin + '/format', { method: 'POST' })).status, 403);
    assert.equal(await new Promise(r => http.get({ host: '127.0.0.1', port: url.port, path: `/?t=${tok}`, headers: { Host: 'evil.example' } }, x => r(x.statusCode))), 403);
    let state; const es = await fetch(`${url.origin}/events?t=${tok}`);
    (async () => { let b = ''; try { for await (const c of es.body) { b += Buffer.from(c); const l = b.split('\n\n'); b = l.pop(); for (const x of l) state = JSON.parse(x.slice(6)); } } catch {} })();
    const until = async f => { for (;;) { if (state && f(state)) return state; await new Promise(r => setTimeout(r, 30)); } };
    const idle = s => s.jobs.every(j => ['done', 'failed'].includes(j.state));
    const post = (a, b) => fetch(`${url.origin}/${a}`, { method: 'POST', headers: H, body: JSON.stringify(b) });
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
