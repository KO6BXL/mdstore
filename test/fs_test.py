#!/usr/bin/env python3
"""Filesystem tests on a simulated disc. Each case has its own mount; cases run in parallel."""
import errno, hashlib, json, os, random, shutil, subprocess, sys, tempfile, threading, time
from concurrent.futures import ThreadPoolExecutor
M = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'mdstore.cjs')

class Env:
    def __init__(s, name, **env):
        s.root = tempfile.mkdtemp(prefix='mdfs-'); s.disc = s.root + '/disc'; s.m = s.root + '/m'; os.mkdir(s.disc)
        s.env = {**os.environ, 'MDSTORE_FAKE': s.disc, 'MDSTORE_SETTLE': '0.5', 'MDSTORE_RETRY': '1', 'XDG_CACHE_HOME': s.root + '/cache', 'HOME': s.root, **env}
    def md(s, *a, ok=True, **env):
        r = subprocess.run(['node', M, *a], env={**s.env, **env}, capture_output=True, text=True, timeout=60)
        assert not ok or r.returncode == 0, (a, r.stdout, r.stderr, s.log())
        return r
    def mount(s, *a): s.md('mount', s.m, *a)
    def umount(s):
        for _ in range(60):   # a failing player only ever makes this refuse, never lose data
            r = s.md('umount', ok='MDSTORE_FAKE_FAIL' not in s.env)
            if not r.returncode: return
            assert 'Still mounted' in r.stderr, (r, s.log())
        raise AssertionError('never unmounted')
    def log(s):
        try: return open(s.root + '/cache/mdstore/mount.log').read()
        except OSError: return ''
    def tree(s): return {os.path.relpath(os.path.join(d, f), s.m): open(os.path.join(d, f), 'rb').read() for d, _, fs in os.walk(s.m) for f in fs}
    def close(s):
        subprocess.run(['fusermount3', '-uz', s.m], capture_output=True); shutil.rmtree(s.root, ignore_errors=True)

def w(p, b): open(p, 'wb').write(b)
def raises(code, f):
    try: f()
    except OSError as e: assert e.errno == code, e; return
    raise AssertionError('expected ' + errno.errorcode[code])

def basics(e):
    e.mount(); m = e.m; big = os.urandom(3_000_000)
    os.makedirs(m + '/a/b'); w(m + '/a/b/big', big); w(m + '/empty', b''); w(m + '/résumé.txt', b'hi')
    subprocess.run(['cp', '-a', os.path.dirname(M) + '/lib/codec.cjs', m + '/a/'], check=True)
    with open(m + '/a/b/big', 'r+b') as f: f.seek(1000); f.write(b'XYZ'); f.truncate(2_000_000)
    want = bytearray(big[:2_000_000]); want[1000:1003] = b'XYZ'
    with open(m + '/empty', 'ab') as f: f.write(b'one'); f.flush(); f.write(b'two')
    assert e.md('ls', ok=False).returncode   # CLI must keep out while mounted
    e.umount(); assert not os.listdir(m); e.mount()
    assert os.path.getsize(m + '/a/b/big') == 2_000_000   # known before reading
    t = e.tree(); assert t['a/b/big'] == bytes(want) and t['empty'] == b'onetwo' and t['resume.txt'] == b'hi', t.keys()
    assert abs(os.stat(m + '/a/codec.cjs').st_mtime - os.stat(os.path.dirname(M) + '/lib/codec.cjs').st_mtime) < 1
    with open(m + '/empty', 'ab') as f: f.write(b'three')    # append to a file still on the disc
    os.rename(m + '/a', m + '/z'); os.remove(m + '/resume.txt'); shutil.rmtree(m + '/z/b')
    e.umount(); e.mount(); t = e.tree(); assert set(t) == {'empty', 'z/codec.cjs'} and t['empty'] == b'onetwothree', t.keys()
    raises(errno.ENAMETOOLONG, lambda: w(m + '/' + 'x' * 90, b'')); raises(errno.EPERM, lambda: os.mkdir(m + '/.Trash-1000'))
    w(m + '/é', b'1'); raises(errno.EEXIST, lambda: w(m + '/e', b'2')); raises(errno.ENOTEMPTY, lambda: os.rmdir(m + '/z'))
    e.umount()

def editors(e):
    e.mount(); m = e.m; w(m + '/doc', b'v1'); w(m + '/x', b'X'); w(m + '/y', b'Y'); time.sleep(3); e.umount(); e.mount()
    w(m + '/.doc.swp', b'junk'); w(m + '/doc.new', b'v2'); os.rename(m + '/doc.new', m + '/doc'); os.remove(m + '/.doc.swp')
    os.rename(m + '/x', m + '/t'); os.rename(m + '/y', m + '/x'); os.rename(m + '/t', m + '/y')    # swap two names
    f = open(m + '/open', 'wb'); f.write(b'gone'); f.flush(); os.remove(m + '/open'); f.write(b'more'); f.close()
    e.umount(); assert 'swp' not in e.log(), e.log()
    e.mount(); assert e.tree() == {'doc': b'v2', 'x': b'Y', 'y': b'X'}, e.tree(); e.umount()

def compressed(e):
    line = b'hello minidisc\n'; big = line * 7_000_000    # 105 MB each: only fit together because they are compressed
    w(e.root + '/log', big); stored = lambda: {f['name']: f['stored'] for f in json.loads(e.md('ls', '--json').stdout.split('\n')[0])['files']}
    for n in ('a', 'b', 'c'): e.md('put', '--compress', '--name=' + n, e.root + '/log')
    assert all(v < 1e6 for v in stored().values()), stored()
    e.mount(); m = e.m; assert os.path.getsize(m + '/a') == len(big) and open(m + '/a', 'rb').read() == big
    with open(m + '/a', 'ab') as f: f.write(b'more')     # an edit keeps the file compressed
    os.remove(m + '/b'); os.remove(m + '/c')             # and this frees what they really took up
    def fill():
        with open(m + '/x', 'wb', 0) as f:
            for _ in range(200): f.write(b'\1' * 1_000_000)
    raises(errno.ENOSPC, fill); os.remove(m + '/x'); w(m + '/new', line * 100_000)
    e.umount(); s = stored(); assert set(s) == {'a', 'new'} and s['a'] < 1e6 and s['new'] > 1.4e6, s
    e.mount(); assert e.tree() == {'a': big + b'more', 'new': line * 100_000}; w(m + '/a', line * 100_000)
    e.umount(); assert stored()['a'] > 1.4e6

def bundles(e):
    m, src = e.m, e.root + '/src'; os.makedirs(src + '/sub/deep'); image = open(os.path.dirname(os.path.abspath(__file__)) + '/fixtures/blue-marble.jpg', 'rb').read()
    w(src + '/blue-marble.jpg', image); w(src + '/sub/é.txt', b'hello ' * 5000); w(src + '/sub/deep/empty', b''); os.utime(src + '/blue-marble.jpg', (1e9, 1e9))
    want = {'blue-marble.jpg': image, 'sub/é.txt': b'hello ' * 5000, 'sub/deep/empty': b''}; tree = lambda *a: {os.path.join(*a, k): v for k, v in want.items()}
    e.md('put', '--bundle', '--compress', '--name=pics', src); w(e.root + '/x', b'X'); e.md('put', e.root + '/x')
    os.unlink(e.disc + '/bundles.json')      # as if written on another computer: read when first opened
    e.mount(); assert sorted(os.listdir(m)) == ['pics', 'x'] and 'get' not in e.log(); assert e.tree() == {**tree('pics'), 'x': b'X'}
    assert e.log().count('get /pics ok') == 1 and os.stat(m + '/pics/blue-marble.jpg').st_mtime == 1e9
    f = m + '/pics/blue-marble.jpg'          # read-only inside, and nothing gets lost trying
    for bad in (lambda: w(f, b''), lambda: open(f, 'ab'), lambda: w(m + '/pics/new', b''), lambda: os.remove(f), lambda: os.rename(f, m + '/out'), lambda: os.rename(m + '/x', m + '/pics/x'),
                lambda: os.truncate(f, 0), lambda: os.mkdir(m + '/pics/d'), lambda: os.rmdir(m + '/pics/sub/deep'), lambda: os.rename(m + '/pics/sub', m + '/sub')): raises(errno.EROFS, bad)
    raises(errno.ENOTEMPTY, lambda: os.rmdir(m + '/pics')); raises(errno.ENOENT, lambda: open(m + '/pics/nope'))
    raises(errno.EISDIR, lambda: os.rename(m + '/x', m + '/pics')); os.mkdir(m + '/d'); os.rename(m + '/pics', m + '/d/pictures')   # but it can be moved
    held = open(m + '/d/pictures/sub/é.txt', 'rb'); os.rename(m + '/d', m + '/new'); assert held.read() == want['sub/é.txt']; held.close()
    os.mkdir(m + '/pics'); w(m + '/pics/own', b'O'); assert e.tree() == {**tree('new/pictures'), 'x': b'X', 'pics/own': b'O'}
    e.umount(); assert 'internal error' not in e.log(), e.log()
    e.mount(); assert e.log().count('get') == 0; assert len(os.listdir(m + '/new/pictures')) == 2 and 'get' not in e.log()     # its list is known now
    assert e.tree() == {**tree('new/pictures'), 'x': b'X', 'pics/own': b'O'}; e.umount()
    e.md('rm', 'new/pictures'); e.mount(); assert set(e.tree()) == {'x', 'pics/own'}; e.umount()

def full(e):
    e.mount(); m = e.m
    def fill():
        with open(m + '/huge', 'wb', 0) as f:
            for _ in range(200): f.write(b'\1' * 1_000_000)
    raises(errno.ENOSPC, fill); os.remove(m + '/huge'); w(m + '/ok', b'fine')
    v = os.statvfs(m); assert 120e6 < v.f_bavail * v.f_bsize < 145e6
    e.umount(); e.mount(); assert e.tree() == {'ok': b'fine'}; e.umount()

def swapped(e):
    e.mount(); m = e.m; w(m + '/a', b'A'); time.sleep(3)
    other = e.root + '/other'; os.mkdir(other); w(e.root + '/theirs', b'T'); e.md('put', e.root + '/theirs', MDSTORE_FAKE=other)
    shutil.copy(e.disc + '/toc.json', e.root + '/mine.json'); shutil.copy(other + '/toc.json', e.disc + '/toc.json')
    before = open(e.disc + '/toc.json').read()
    w(m + '/b', b'B'); os.remove(m + '/a')
    r = e.md('umount', ok=False); assert r.returncode and 'different disc' in r.stderr, r
    assert open(e.disc + '/toc.json').read() == before       # the wrong disc was not touched
    shutil.copy(e.root + '/mine.json', e.disc + '/toc.json'); e.umount()
    e.mount(); assert e.tree() == {'b': b'B'}
    w(m + '/c', b'C'); shutil.copy(other + '/toc.json', e.disc + '/toc.json')
    r = e.md('umount', '--force', ok=False); d = [x for x in os.listdir(e.root) if x.startswith('mdstore-unsaved')]
    assert r.returncode and open(f'{e.root}/{d[0]}/c').read() == 'C', r

def stalled(e):
    w(e.root + '/a', b'A'); e.md('put', e.root + '/a'); e.env.update(MDSTORE_FAKE_HANG='1', MDSTORE_STALL='2'); e.mount('--no-verify')
    raises(errno.EIO, lambda: open(e.m + '/a', 'rb').read()); w(e.m + '/b', b'B'); e.env['MDSTORE_FAKE_HANG'] = ''; e.umount()
    e.mount(); assert e.tree() == {'a': b'A', 'b': b'B'}; e.umount()

def killed(e):
    e.env['MDSTORE_SETTLE'] = '60'; e.mount(); w(e.m + '/a', b'precious')
    os.kill(json.load(open(e.disc + '/mdstore-mount.json'))['pid'], 9); time.sleep(.3); subprocess.run(['fusermount3', '-uz', e.m])
    out = e.md('mount', e.m).stdout; d = [x for x in os.listdir(e.root) if x.startswith('mdstore-unsaved')]
    assert 'now in' in out and open(f'{e.root}/{d[0]}/a').read() == 'precious', out
    w(e.m + '/b', b'B'); subprocess.run(['fusermount3', '-u', e.m], check=True)   # plain unmount still writes
    while os.path.exists(e.disc + '/mdstore-mount.json'): time.sleep(.1)
    e.mount(); assert e.tree() == {'b': b'B'}; e.umount()

def chaos_flaky(e): e.env.update(MDSTORE_FAKE_FAIL='0.12', MDSTORE_RETRY='0.1'); chaos(e)
def chaos(e, seed=None):
    """Random operations from several threads, mirrored in a normal folder, across remounts."""
    seed = seed or random.randrange(1 << 30); e.seed = seed; e.env['MDSTORE_SETTLE'] = '0.05'; ref = e.root + '/ref'; os.mkdir(ref)
    for rnd in range(3):
        e.mount(); errs = []
        def go(n):
            r = random.Random(f'{seed}{rnd}{n}'); end = time.time() + 5
            try:
                while time.time() < end:
                    a, b = (f'/t{n}{r.randrange(5)}' for _ in 'ab'); op = r.random(); ex = os.path.exists(ref + a)
                    data = r.randbytes(r.choice([0, 10, 5000, 200000])); off = r.randrange(1000)
                    for base in (e.m, ref):
                        if op < .35: w(base + a, data)
                        elif op < .55 and ex:
                            with open(base + a, 'r+b') as f: f.seek(off); f.write(data[:3000])
                        elif op < .7 and ex: os.rename(base + a, base + b)
                        elif op < .8 and ex: os.remove(base + a)
                        elif op < .85 and ex: os.truncate(base + a, off)
                    if ex and op > .85: assert open(e.m + a, 'rb').read() == open(ref + a, 'rb').read(), a
                    time.sleep(r.random() * .2)
            except BaseException as x: errs.append(repr(x))
        ts = [threading.Thread(target=go, args=(n,)) for n in range(4)]; [t.start() for t in ts]; [t.join() for t in ts]
        assert not errs, errs
        e.umount(); assert 'internal error' not in e.log(), e.log(); e.mount()
        real, e.m = e.m, ref; want = e.tree(); e.m = real; got = e.tree()
        assert got == want, {k: (len(got.get(k, b'')), len(want.get(k, b''))) for k in {*got, *want} if got.get(k) != want.get(k)}
        e.umount()

def run(f):
    e = Env(f.__name__); t = time.time()
    try: f(e); return f'ok   {f.__name__} ({time.time() - t:.1f}s)'
    except BaseException as x:
        import traceback; return f'FAIL {f.__name__} seed={getattr(e, "seed", "")}\n{traceback.format_exc()}\n{e.log()[-2500:]}'
    finally: e.close()
cases = [f for f in [chaos_flaky, chaos, basics, editors, compressed, bundles, full, swapped, killed, stalled] if not sys.argv[1:] or f.__name__ in sys.argv[1:]]
with ThreadPoolExecutor(3) as p: out = list(p.map(run, cases))
print('\n'.join(out)); sys.exit(any(o.startswith('FAIL') for o in out))
