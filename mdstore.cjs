#!/usr/bin/env node
'use strict';
const fs = require('fs'), path = require('path');
const { parseArgs } = require('util');
const codec = require('./lib/codec.cjs'), zip = require('./lib/zip.cjs');
const { blocksIn, cells, NAME_CELLS } = require('./lib/device.cjs');

const HELP = `mdstore - keep files on a MiniDisc

  mdstore ls                         list files and free space
  mdstore put <file|folder>...       write files      --to <folder>  --verify  --force (replace)
  mdstore get <name>...              read files back  -o <folder>    --all     --force (overwrite)
  mdstore verify [name]...           read files and check them (default: all)
  mdstore mv <old> <new>             rename or move
  mdstore rm <name>...               delete           (#8 means track 8, for music tracks)
  mdstore format --yes               erase the whole disc, music included
  mdstore gui                        open the file browser
  mdstore mount [folder]             use the disc as a folder (default ~/MiniDisc)
  mdstore status                     show what is still waiting to be written
  mdstore umount                     finish writing and unmount

A folder name works anywhere a file name does for get, verify and rm.
Do not play data tracks: they are noise.`;

const { values: opt, positionals } = parseArgs({
    allowPositionals: true,
    options: {
        to: { type: 'string' }, name: { type: 'string' }, out: { type: 'string', short: 'o' }, expect: { type: 'string' }, port: { type: 'string' },
        verify: { type: 'boolean' }, force: { type: 'boolean' }, all: { type: 'boolean' }, yes: { type: 'boolean' },
        json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' }, 'no-open': { type: 'boolean' }, 'no-verify': { type: 'boolean' },
        // Used by the GUI and the mount, so not in the help.
        'expect-disc': { type: 'string' }, relist: { type: 'boolean' }, compress: { type: 'boolean' },
        bundle: { type: 'boolean' }, raw: { type: 'boolean' },
    },
});
const [cmd, ...args] = positionals;

const human = n => { const u = ['B', 'KB', 'MB']; let i = 0; while (n >= 1000 && i < 2) { n /= 1000; i++; } return `${i ? n.toFixed(1) : n} ${u[i]}`; };
const emit = o => { if (opt.json) process.stdout.write(JSON.stringify(o) + '\n'); };
const say = s => { if (!opt.json) console.log(s); };
let lastDraw = 0;
function progress(phase, name) {
    const t0 = Date.now();
    return (done, total) => {
        const now = Date.now(), end = done >= total;
        if (!end && now - lastDraw < 250) return;
        lastDraw = now;
        const secs = (now - t0) / 1000, eta = done && secs > 2 ? Math.round(secs * (total - done) / done) : null;
        if (opt.json) return emit({ event: 'progress', phase, name, done, total, eta });
        if (!process.stderr.isTTY) return;
        const w = 24, f = Math.round(w * done / total);
        process.stderr.write(`\r\x1b[K${phase} ${name.slice(-40)} [${'#'.repeat(f)}${'.'.repeat(w - f)}] ${Math.floor(100 * done / total)}%${eta != null && !end ? `  ${eta}s left` : ''}${end ? '\n' : ''}`);
    };
}

// If the GUI or terminal goes away mid-write, finish the file anyway: a cut-off write can damage the disc.
for (const s of [process.stdout, process.stderr]) s.on('error', () => {});
process.on('SIGHUP', () => { if (!writing) process.exit(129); });
let writing = false, cancelled = false;
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => {
    if (cancelled) process.exit(130);
    cancelled = true;
    process.stderr.write(writing ? '\nFinishing this file first, so the disc stays valid. Press Ctrl+C again to force quit.\n' : '\nStopping...\n');
});
const checkCancel = () => { if (cancelled) throw new Error('Cancelled'); };

// Identifies the disc by its contents, so queued changes are never applied to a different one.
const signature = disc => codec.sha256(Buffer.from(JSON.stringify(disc.tracks.map(t => [t.title, t.seconds])))).slice(0, 16);
const usable = blocks => Math.floor(blocks * codec.PAYLOAD / 1.13); // file contents that fit, after error correction
const files = disc => disc.tracks.map(t => {
    const p = codec.parseTitle(t.title);
    // stored: roughly what the contents take up on the disc, which is less than size for a compressed file.
    return p ? { ...t, ...p, stored: Math.min(p.size, usable(blocksIn(t.seconds))), data: true } : { ...t, data: false };
});

// A bundle has to be read in full before its contents can be listed, so lists are remembered on this computer.
const listsFile = process.env.MDSTORE_FAKE ? path.join(process.env.MDSTORE_FAKE, 'bundles.json')
    : path.join(process.env.XDG_CACHE_HOME || path.join(require('os').homedir(), '.cache'), 'mdstore', 'bundles.json');
const listKey = t => JSON.stringify([t.title, t.seconds]);
const learnt = new Map(); // by this process, in case the file can't be written
function lists() {
    let saved = {}; try { saved = JSON.parse(fs.readFileSync(listsFile)); } catch { /* none yet */ }
    return new Map([...Object.entries(saved), ...learnt]);
}
function remember(track, entries) {
    learnt.set(listKey(track), entries);
    const all = lists(); all.delete(listKey(track)); all.set(listKey(track), entries);
    try {
        fs.mkdirSync(path.dirname(listsFile), { recursive: true, mode: 0o700 });
        fs.writeFileSync(listsFile + '.new', JSON.stringify(Object.fromEntries([...all].slice(-200))), { mode: 0o600 });
        fs.renameSync(listsFile + '.new', listsFile);
    } catch { /* it will be read from the disc instead */ }
}
const entriesOf = z => zip.index(z).map(({ name, size, mtime }) => ({ name, size, mtime }));

function select(disc, names) {
    const all = files(disc), out = new Map();
    for (const raw of names) {
        const track = /^#(\d+)$/.exec(raw);
        let hit;
        if (track) hit = all.filter(f => f.index === Number(track[1]) - 1);
        else {
            const n = codec.toTitleName(codec.cleanPath(raw));
            hit = all.filter(f => f.data && f.name === n);
            if (!hit.length) hit = all.filter(f => f.data && f.name.startsWith(n + '/'));
            if (!hit.length) hit = within(all, codec.cleanPath(raw));
        }
        if (!hit.length) throw new Error(`Not on this disc: ${raw}`);
        // only: the names wanted from inside a bundle, unless all of it is.
        for (const f of hit) { const old = out.get(f.index); out.set(f.index, { ...f, only: old ? old.only && f.only && [...old.only, ...f.only] : f.only }); }
    }
    return [...out.values()];
}

/** Finds the bundle that a path leads into. */
function within(all, name) {
    const parts = name.split('/');
    for (let i = 1; i < parts.length; i++) {
        const n = codec.toTitleName(parts.slice(0, i).join('/')), hit = all.filter(f => f.bundle && f.name === n);
        if (hit.length) return hit.map(f => ({ ...f, only: [parts.slice(i).join('/')] }));
    }
    return [];
}
const whole = list => { const f = list.find(x => x.only); if (f) throw new Error(`${f.only[0]} is inside the bundle ${f.name}, which can only be changed as a whole`); return list; };
/** A bundle looks like a folder, so nothing else may be inside a folder of that name. */
function checkBundles(others, added) {
    for (const a of added) for (const o of others) {
        if (o.bundle && a.name.startsWith(o.name + '/')) throw new Error(`${o.name} is a bundle, so nothing can be added to it`);
        if (a.bundle && o.name.startsWith(a.name + '/')) throw new Error(`There already is a folder named ${a.name} on the disc`);
    }
}

function collect(p, base, out) {
    const st = fs.statSync(p);
    if (st.isDirectory()) for (const e of fs.readdirSync(p).sort()) collect(path.join(p, e), `${base}/${e}`, out);
    else if (st.isFile()) out.push({ path: p, name: codec.cleanPath(base), size: st.size, mtime: st.mtimeMs });
    return out;
}

async function readFile(dev, f, phase = 'Reading') {
    const raw = await dev.read(f.index, progress(phase, f.name), () => cancelled);
    const r = codec.decode(raw);
    if (r.repaired) { say(`  repaired ${r.repaired} damaged blocks in ${f.name}`); emit({ event: 'repaired', name: f.name, blocks: r.repaired }); }
    return r;
}

// Lets the GUI and the mount follow what is on the disc.
function report(d) {
    const known = lists();
    const r = { free: usable(Math.max(0, d.freeBlocks - RESERVE)), total: usable(d.totalBlocks), names: Math.max(0, d.freeCells) / NAME_CELLS, files: files(d).map(f => (f.bundle ? { ...f, entries: known.get(listKey(f)) } : f)) };
    emit({ event: 'list', signature: signature(d), device: d.device, title: d.title, writable: d.writable, ...r });
    return r;
}

function checkNames(disc, need) {
    if (need > disc.freeCells) throw new Error('The disc has no room for more file names, even if it has space for the files. Delete some files, use shorter names, or put many small files in one bundle or .zip');
}

function bundle(name, found) {
    const content = zip.pack(found.map(f => ({ name: f.name, data: fs.readFileSync(f.path), mtime: f.mtime })), opt.compress);
    return { name: codec.cleanPath(name), bundle: true, content, entries: entriesOf(content), mtime: Date.now() };
}
function save(dest, content, mtime) {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    try { fs.writeFileSync(dest, content, { flag: opt.force ? 'w' : 'wx' }); } catch (e) {
        if (e.code === 'EEXIST') throw new Error(`${dest} already exists (use --force to overwrite)`);
        throw e;
    }
    if (Number.isFinite(mtime)) fs.utimesSync(dest, new Date(), new Date(mtime));
    return dest;
}
function unpack(content, root, name, only) {
    const all = zip.index(content), wanted = n => all.filter(e => e.name === n || e.name.startsWith(n + '/'));
    const list = only ? new Set(only.flatMap(n => { const w = wanted(n); if (!w.length) throw new Error(`Not in the bundle ${name}: ${n}`); return w; })) : all;
    for (const e of list) say(`Saved ${save(path.join(root, name, e.name), zip.extract(content, e), e.mtime || undefined)} (${human(e.size)})`);
}

const commands = {
    async ls(dev) {
        const { free, total, names, files: fl } = report(await dev.list());
        for (const f of fl) say(f.data ? `${human(f.size).padStart(10)}  ${f.name}${f.bundle ? `/  (bundle${f.entries ? ` of ${f.entries.length}` : ''})` : ''}` : `${'music'.padStart(10)}  #${f.index + 1} ${f.title || '(untitled)'}`);
        say(`${fl.length ? '' : 'Empty disc. '}About ${human(free)} free of ${human(total)}, ${Math.floor(names * 100)}% of the space for names left`);
    },
    async put(dev) {
        if (!args.length) throw new Error('Nothing to write');
        const found = args.flatMap(a => { const p = path.resolve(a); return collect(p, opt.bundle ? '' : opt.name || path.basename(p), []); });
        // The GUI collects the files of a bundle in one folder.
        const list = opt.bundle && found.length ? [bundle(opt.name, found)] : found;
        if (opt.name && list.length !== 1) throw new Error('--name needs exactly one file');
        if (!list.length) throw new Error('No files found');
        if (opt.to) list.forEach(f => { f.name = codec.cleanPath(`${opt.to}/${f.name}`); });
        const names = list.map(f => codec.toTitleName(f.name));
        const dup = names.find((n, i) => names.indexOf(n) !== i);
        if (dup) throw new Error(`Two files would have the same name on the disc: ${dup}`);
        let disc = await dev.list();
        report(disc);
        if (!disc.writable) throw new Error('This disc is write-protected or not recordable');
        const taken = n => files(disc).filter(f => f.data && f.name === n);
        if (!opt.force) for (const n of names) if (taken(n).length) throw new Error(`Already on the disc: ${n} (use --force to replace it)`);
        if (disc.tracks.length + list.length > 254) throw new Error(`A MiniDisc holds at most 254 tracks. Put many small files in a .zip or .tar first.`);
        checkBundles(files(disc).filter(f => f.data && !names.includes(f.name)), list.map((f, i) => ({ name: names[i], bundle: f.bundle })));
        for (const [i, f] of list.entries()) {
            checkCancel();
            const content = f.content || fs.readFileSync(f.path), size = content.length;
            const enc = codec.encode(content, { mtime: f.mtime, name: f.bundle ? f.name + '/' : f.name, compress: opt.compress && !f.bundle });
            const need = enc.length / codec.BLOCK;
            if (need > disc.freeBlocks - RESERVE) throw new Error(`Not enough space for ${f.name}: needs ${human(need * codec.BLOCK)}, ${human(Math.max(0, disc.freeBlocks - RESERVE) * codec.BLOCK)} left`);
            const title = codec.makeTitle(f.name, size, f.bundle);
            checkNames(disc, cells(title));
            writing = true;
            let index;
            try { index = await dev.write(title, enc, progress('Writing', f.name)); } finally { writing = false; }
            disc = await dev.list();
            const got = disc.tracks[index];
            if (!got || got.title !== title) throw new Error(`The player did not keep the name of ${f.name} (title space may be full). It is track ${index + 1}.`);
            if (opt.verify) await readFile(dev, { index, name: f.name }, 'Checking');
            // Only drop the old copy once the new one is safely down.
            for (const old of taken(names[i]).filter(o => o.index !== index).sort((a, b) => b.index - a.index)) await dev.erase(old.index);
            if (taken(names[i]).length > 1) disc = await dev.list();
            if (f.bundle) remember(disc.tracks.findLast(t => t.title === title), f.entries);
            say(`${opt.verify ? 'Wrote and checked' : 'Wrote'} ${f.name} (${human(size)})`);
            emit({ event: 'wrote', name: f.name });
            report(disc);
        }
    },
    async get(dev) {
        const disc = await dev.list();
        const list = opt.all ? files(disc).filter(f => f.data) : select(disc, args);
        if (!list.length) throw new Error('Nothing to read');
        const root = path.resolve(opt.out || '.');
        for (const f of list) {
            if (!f.data) throw new Error(`Track ${f.index + 1} is music, not a file`);
            checkCancel();
            const { meta, content } = await readFile(dev, f);
            // The full name is in the file header, unless the track was renamed afterwards.
            const given = codec.cleanPath(meta.name), name = codec.toTitleName(given) === f.name ? given : f.name;
            if (f.bundle) { remember(f, entriesOf(content)); report(disc); }
            if (f.bundle && !opt.raw) { unpack(content, root, name, f.only); continue; }
            const dest = save(path.join(root, f.bundle ? name + '.zip' : name), content, meta.mtime);
            say(`Saved ${dest} (${human(content.length)})`);
            emit({ event: 'saved', name, path: dest, compressed: meta.enc !== 'raw' });
        }
    },
    async verify(dev) {
        const disc = await dev.list(), list = args.length ? whole(select(disc, args)) : files(disc).filter(f => f.data);
        let bad = 0;
        for (const f of list) {
            checkCancel();
            try { await readFile(dev, f, 'Checking'); say(`OK       ${f.name}`); emit({ event: 'verified', name: f.name }); } catch (e) {
                if (!(e instanceof codec.DamagedError)) throw e;
                bad++; say(`DAMAGED  ${f.name}: ${e.message}`); emit({ event: 'damaged', name: f.name, message: e.message });
            }
        }
        if (bad) throw new Error(`${bad} damaged file(s)`);
    },
    async mv(dev) {
        if (args.length !== 2) throw new Error('Usage: mdstore mv <old> <new>');
        const disc = await dev.list(), src = codec.toTitleName(codec.cleanPath(args[0])), dst = codec.toTitleName(codec.cleanPath(args[1]));
        const moves = whole(select(disc, [args[0]])).map(f => ({ f, to: codec.toTitleName(f.name === src ? dst : dst + f.name.slice(src.length)) }));
        for (const { f, to } of moves) {
            if (!f.data) throw new Error('Only files can be renamed');
            if (files(disc).some(o => o.data && o.name === to)) throw new Error(`Already on the disc: ${to}`);
        }
        const moved = new Set(moves.map(m => m.f.index));
        checkBundles(files(disc).filter(o => o.data && !moved.has(o.index)), moves.map(({ f, to }) => ({ name: to, bundle: f.bundle })));
        const title = ({ f, to }) => codec.makeTitle(to, f.size, f.bundle);
        checkNames(disc, moves.reduce((n, m) => n + cells(title(m)) - cells(m.f.title), 0));
        for (const m of moves) {
            await dev.rename(m.f.index, title(m));
            const entries = m.f.bundle && lists().get(listKey(m.f)); if (entries) remember({ ...m.f, title: title(m) }, entries);
        }
        say(`Moved ${args[0]} to ${dst}`);
    },
    async rm(dev) {
        if (!args.length) throw new Error('Nothing to delete');
        const list = whole(select(await dev.list(), args));
        if (opt.expect !== undefined && list.some(f => f.title !== opt.expect)) throw new Error('The disc has changed. Refresh and try again.');
        for (const f of list.sort((a, b) => b.index - a.index)) { await dev.erase(f.index); say(`Deleted ${f.name || f.title || `track ${f.index + 1}`}`); }
    },
    async format(dev) {
        const d = await dev.list();
        if (!opt.yes) throw new Error(`This erases all ${d.tracks.length} tracks on the disc. Run again with --yes to do it.`);
        await dev.format(); say('Disc erased');
    },
};
const RESERVE = 64; // spare sectors: the recorder allocates in clusters of 32

// Marks errors that come from the player, so the GUI knows that trying again may help.
async function onPlayer(f) {
    try { return await f(); } catch (e) { if (e?.code === 'refused') throw e; throw Object.assign(new Error(e?.message || String(e), { cause: e }), { code: 'player' }); }
}
const guarded = dev => new Proxy(dev, { get: (d, k) => (typeof d[k] === 'function' ? (...a) => onPlayer(() => d[k](...a)) : d[k]) });

// While mounted, the filesystem owns the disc.
const lockFile = () => path.join(process.env.MDSTORE_FAKE || process.env.XDG_RUNTIME_DIR || require('os').tmpdir(), 'mdstore-mount.json');
function mounted() {
    try { const l = JSON.parse(fs.readFileSync(lockFile())); process.kill(l.pid, 0); return l; } catch { return null; }
}
function filesystem() {
    const flags = [...(opt['no-verify'] ? ['--no-verify'] : []), ...(opt.force ? ['--force'] : [])];
    const r = require('child_process').spawnSync('python3', [path.join(__dirname, 'lib', 'fs.py'), cmd === 'unmount' ? 'umount' : cmd, '--lock', lockFile(), ...flags, ...args.slice(0, 1).map(a => path.resolve(a))],
        { stdio: 'inherit', env: { ...process.env, MDSTORE_NODE: process.execPath } });
    if (r.error) throw new Error(r.error.code === 'ENOENT' ? 'Mounting needs python3' : r.error.message);
    process.exit(r.status ?? 1);
}

(async () => {
    if (!cmd || opt.help) return console.log(HELP);
    if (cmd === 'gui') return require('./lib/gui.cjs').start({ port: Number(opt.port) || 0, open: !opt['no-open'] });
    if (['mount', 'umount', 'unmount', 'status'].includes(cmd)) return filesystem();
    if (!Object.hasOwn(commands, cmd)) throw new Error(`Unknown command: ${cmd}\n\n${HELP}`);
    const m = !process.env.MDSTORE_MOUNT && mounted();
    if (m) throw new Error(`The disc is mounted at ${m.mountpoint}. Use the files there, or run: mdstore umount`);
    const dev = guarded(await onPlayer(() => require('./lib/device.cjs').open()));
    if (opt['expect-disc'] && signature(await dev.list()) !== opt['expect-disc']) throw Object.assign(new Error('A different disc is in the player'), { code: 'disc-changed' });
    await commands[cmd](dev);
    if (opt.relist) await commands.ls(dev);
    emit({ event: 'done' });
    process.exit(0);
})().catch(e => {
    if (opt.json) emit({ event: 'error', message: e.message, code: e.code }); else console.error(`\nError: ${e.message}`);
    if (process.env.MDSTORE_DEBUG) console.error(e);
    process.exit(1);
});
