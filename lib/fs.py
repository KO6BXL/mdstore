"""Mounts the disc as a folder. Run through: mdstore mount

Files are fetched whole on first read and kept in a local cache. Changes go to the cache at once and
are written to the disc by a single worker thread once things have been quiet for a few seconds. The
worker compares what the disc holds with what it should hold, and runs one mdstore command at a time.
"""
import argparse, datetime, errno, json, os, re, shutil, signal, stat, subprocess, sys, tempfile, threading, time, unicodedata, zipfile

HERE = os.path.dirname(os.path.abspath(__file__))
CLI = os.path.join(HERE, '..', 'mdstore.cjs')
XATTR = 'user.mdstore'
SETTLE = float(os.environ.get('MDSTORE_SETTLE', 4))
STALL = float(os.environ.get('MDSTORE_STALL', 150))   # seconds without news before a read is given up
RETRY = float(os.environ.get('MDSTORE_RETRY', 15))
CACHE = os.path.join(os.environ.get('XDG_CACHE_HOME') or os.path.expanduser('~/.cache'), 'mdstore')
PER_FILE = 90_000    # rough disc cost of a file beyond its contents
MAX_FILES = 250
HIDDEN = '.fuse_hidden'   # libfuse's name for deleted files that are still open
SWAP = '.mdstore-swap-'


def disc_name(path):
    """Same rule as toTitleName in codec.cjs. Paths over its length limit are refused instead."""
    s = re.sub('[\u0300-\u036f]', '', unicodedata.normalize('NFKD', path))
    return re.sub(r"[^A-Za-z0-9 ._\-/()&'+!#$%,=@]", '_', s)


def fail(code):
    raise OSError(code, os.strerror(code))


def log(*a):
    print(datetime.datetime.now().strftime('%H:%M:%S'), *a, file=sys.stderr, flush=True)


class File:
    def __init__(self, path, size=0, mtime=0.0, disc=None):
        self.path, self.size, self.mtime, self.disc = path, size, mtime, disc
        self.fd = None        # open cache file, once the contents are local
        self.cache = None
        self.dirty = False
        self.packed = False   # added with compression, so edits keep it
        self.version = 0
        self.opens = 0
        self.want = False     # someone is waiting for the contents
        self.error = 0
        self.member = None    # (bundle, name) for a file inside a bundle


class Bundle(File):
    """One track that holds a folder. It can be renamed, but what is inside is read-only."""

    def __init__(self, path, size=0, mtime=0.0, disc=None, entries=None):
        super().__init__(path, size, mtime, disc)
        self.tree = None      # name -> (size, time), once known
        self.members = {}
        self.fill(entries)

    def fill(self, entries):
        if entries is not None:
            self.tree = {e['name']: (e['size'], e['mtime'] / 1000 or self.mtime) for e in entries}
            self.folders = {n[:m.start()] for n in self.tree for m in re.finditer('/', n)}


class Disc:
    """State shared by the filesystem calls and the worker. self.cv guards everything."""

    def __init__(self, cache, verify):
        self.cv = threading.Condition(threading.RLock())
        self.cache, self.verify = cache, verify
        self.files, self.dirs, self.handles = {}, {'/'}, {}
        self.bundles = {}     # path -> Bundle; the path is in dirs too
        self.gone = set()     # names on the disc that should be deleted
        self.held = {}        # every file on the disc right now: name -> size
        self.stored = {}      # the same, but name -> rough size after compression
        self.suspect = set()  # names a failed command may or may not have changed
        self.free = self.total = 0
        self.signature = None
        self.seq = 0
        self.changed = 0.0    # time of the last change
        self.flushing = self.final = self.stopped = False
        self.busy = self.error = None
        self.retry_at = 0.0
        self.wrote = 0

    def every(self):
        return [*self.files.values(), *self.bundles.values()]

    def bundle_at(self, path):
        """The bundle that this path leads into, if any."""
        return next((b for p, b in self.bundles.items() if path.startswith(p + '/')), None)

    # ---- running mdstore ----
    def run(self, *args, check=True):
        cmd = [os.environ.get('MDSTORE_NODE', 'node'), CLI, '--json', '--relist']
        if check:
            cmd.append('--expect-disc=' + self.signature)
        out = {}
        p = subprocess.Popen([*cmd, *args], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, text=True,
                             env={**os.environ, 'MDSTORE_MOUNT': '1'}, start_new_session=True)
        heard, stop, killed = [time.time()], threading.Event(), []
        def watchdog():     # reads only: cutting off a write could damage the disc
            while not stop.wait(1):
                if time.time() - heard[0] > STALL:
                    log('no progress, stopping the read')
                    p.terminate()     # lets it take its patches back out of the player
                    if not stop.wait(min(STALL, 20)):
                        p.kill()
                        killed.append(True)
                    return
        if args[0] == 'get':
            threading.Thread(target=watchdog, daemon=True).start()
        for line in p.stdout:
            heard[0] = time.time()
            try:
                e = json.loads(line)
                out[e['event']] = e
            except (ValueError, KeyError, TypeError):
                continue
            if e['event'] == 'progress' and self.busy and e.get('total'):
                self.busy['percent'] = 100 * e['done'] // e['total']
            if e['event'] == 'repaired':
                log(f"repaired {e['blocks']} damaged blocks in {e['name']}")
        code = p.wait()
        stop.set()
        if code and 'error' not in out:
            out['error'] = {'message': 'The player stopped responding. Unplug it, take the battery out for a few seconds, and reconnect it' if killed else 'mdstore stopped unexpectedly'}
        return out

    def took(self, listing):
        self.signature = listing['signature']
        self.free, self.total = listing['free'], listing['total']
        self.held = {f['name']: f['size'] for f in listing['files'] if f['data']}
        self.stored = {f['name']: f['stored'] for f in listing['files'] if f['data']}

    def load(self, listing):
        self.took(listing)
        now = time.time()
        self.files, self.dirs, self.gone, self.bundles = {}, {'/'}, set(), {}
        bundles = []
        for f in listing['files']:
            if not f['data']:
                continue
            path = '/' + f['name']
            # Anything that cannot be shown faithfully is left out, and so is never touched.
            if disc_name(path) != path or os.path.normpath(path) != path or path in self.files or f['name'].startswith((HIDDEN, SWAP)):
                log('not shown:', f['name'])
                continue
            if f.get('bundle'):
                bundles.append(Bundle(path, f['size'], now, f['name'], f.get('entries')))
            else:
                self.files[path] = File(path, f['size'], now, f['name'])
        for path in list(self.files):
            self.add_parents(path)
        for b in sorted(bundles, key=lambda b: b.path):
            if b.path in self.dirs or b.path in self.files or self.bundle_at(b.path):
                log('not shown, the name is used twice:', b.path)
                continue
            self.bundles[b.path] = b
            self.dirs.add(b.path)
            self.add_parents(b.path)
        for path in [p for p in self.files if p in self.dirs]:
            log('not shown, a folder has the same name:', path)
            del self.files[path]

    def add_parents(self, path):
        while path != '/':
            path = os.path.dirname(path)
            self.dirs.add(path)

    # ---- worker ----
    def cost(self, f, size=None):
        size = f.size if size is None else size
        if f.packed and f.disc in self.held:   # assume that only what was added does not shrink
            size = min(size, self.stored[f.disc] + max(0, size - self.held[f.disc]))
        return size + PER_FILE

    def pending(self):
        return [f for f in self.every() if not self.hidden(f) and (f.dirty or (f.disc and f.disc != disc_name(f.path)[1:]))]

    def hidden(self, f):
        return os.path.basename(f.path).startswith(HIDDEN)

    def next_action(self):
        for f in self.every():
            if f.want:
                return ('get', f)
        now = time.time()
        if now < self.retry_at or (now - self.changed < SETTLE and not self.flushing):
            return None
        want = lambda f: disc_name(f.path)[1:]
        live = [f for f in self.every() if not self.hidden(f)]
        owner = {f.disc: f for f in self.every() if f.disc}
        blocked = None
        for f in live:
            if f.disc and not f.dirty and want(f) != f.disc:
                n = want(f)
                if n in self.gone:
                    return ('rm', n)
                if n not in self.held:
                    return ('mv', f, n)
                blocked = blocked or f
        for f in live:
            if not f.dirty or (f.opens and not self.final):
                continue
            n = want(f)
            if n in self.held and owner.get(n) not in (None, f):
                continue
            if self.cost(f) > self.free:   # no room to keep the old copy until the new one is written
                if self.gone:
                    return ('rm', next(iter(self.gone)))
                if f.disc:
                    return ('rm', f.disc)
            return ('put', f, n)
        rewriting = {want(f) for f in live if f.dirty}
        for n in self.gone:
            if n not in rewriting:
                return ('rm', n)
        if blocked and not blocked.disc.startswith(SWAP):   # names being swapped
            self.seq += 1
            return ('mv', blocked, f'{SWAP}{self.seq}')
        return None

    def work(self):
        while True:
            with self.cv:
                act = self.next_action()
                if act is None:
                    if self.stopped:
                        return
                    self.cv.notify_all()
                    self.cv.wait(0.25 if self.pending() or self.gone or self.flushing else 5)
                    continue
                kind, target = act[0], act[1]
                name = target.path if isinstance(target, File) else '/' + target
                self.busy = {'action': {'get': 'reading', 'put': 'writing', 'mv': 'renaming', 'rm': 'deleting'}[kind], 'name': name}
            names = set()
            if kind != 'get':
                names = {x for x in (act[-1], getattr(target, 'disc', None)) if isinstance(x, str)}
            try:
                error = self.resync() or getattr(self, 'do_' + kind)(*act[1:])
            except Exception as e:   # the worker must survive anything
                error = {'message': f'{type(e).__name__}: {e}'}
                log('internal error', repr(e))
            with self.cv:
                if kind == 'get':
                    target.want = False
                    target.error = errno.EIO if error else 0
                if error:
                    if error.get('code') != 'disc-changed':
                        self.suspect |= names
                    log(f"{kind} {name} failed: {error['message']}")
                    if error.get('code') == 'disc-changed' and not self.pending() and not self.gone and not self.handles:
                        self.busy = None
                        out = self.run('ls', check=False)
                        if 'list' in out:
                            log('different disc: reloading')
                            self.load(out['list'])
                    elif kind != 'get' or error.get('code') == 'disc-changed':
                        self.error, self.retry_at = error['message'], time.time() + RETRY
                else:
                    self.error = None
                    log(kind, name, 'ok')
                self.busy = None
                self.cv.notify_all()

    def resync(self):
        """After a failed change, accept the disc again only if nothing else on it differs."""
        if not self.suspect:
            return None
        r = self.run('ls', check=False)
        if 'list' not in r:
            return r.get('error') or {'message': 'the disc could not be read'}
        now = {f['name']: f['size'] for f in r['list']['files'] if f['data']}
        if any(now.get(n) != self.held.get(n) for n in {*now, *self.held} - self.suspect):
            return {'message': 'A different disc is in the player', 'code': 'disc-changed'}
        with self.cv:
            self.took(r['list'])
            for f in self.every():
                if f.disc in self.suspect and f.disc not in now:
                    # A half-done rename or replacement. Find it under its new name, or write it again.
                    n = disc_name(f.path)[1:]
                    f.disc = n if n in now else None
                    if f.disc is None and f.fd is not None and not isinstance(f, Bundle):
                        f.dirty = True
            self.suspect = set()
        return None

    def do_get(self, f):
        with self.cv:
            self.seq += 1
            version, name, out = f.version, f.disc, os.path.join(self.cache, f'r{self.seq}')
        r = self.run('get', '--raw', '-o', out, '--', './' + name)
        if 'saved' not in r:
            return r.get('error') or {'message': 'nothing was read'}
        with self.cv:
            if f.version == version and f.fd is None:
                self.adopt(f, r['saved']['path'])
                f.packed = r['saved']['compressed']
                if isinstance(f, Bundle):
                    f.fill(next(x.get('entries') for x in r['list']['files'] if x.get('bundle') and x['name'] == name))
        return None

    def adopt(self, f, path):
        f.cache, f.fd = path, os.open(path, os.O_RDWR)
        st = os.fstat(f.fd)
        f.size, f.mtime = st.st_size, st.st_mtime

    def do_put(self, f, name):
        snap = os.path.join(self.cache, 'sending')
        with self.cv:
            if not f.dirty or f.fd is None or self.files.get(f.path) is not f:
                return None    # changed its mind since this was picked
            version, path, packed = f.version, f.path, f.packed
            shutil.copyfile(f.cache, snap)
            os.utime(snap, (f.mtime, f.mtime))
        flags = ['--verify'] * self.verify + ['--compress'] * packed
        r = self.run('put', '--force', *flags, '--name=' + path[1:], '--', snap)
        with self.cv:
            if 'error' in r or 'list' not in r:
                return r.get('error') or {'message': 'the disc could not be read back'}
            self.took(r['list'])
            if f.disc and f.disc != name:
                self.gone.add(f.disc)
            self.gone.discard(name)
            if f in self.files.values():
                f.disc = name
            else:
                self.gone.add(name)   # deleted while it was being written
            if f.version == version:
                f.dirty = False
            self.wrote += 1
            self.journal()

    def do_mv(self, f, name):
        with self.cv:
            old = f.disc
        r = self.run('mv', '--', './' + old, './' + name)
        if 'error' in r:
            return r['error']
        with self.cv:
            self.took(r['list'])
            f.disc = name
            if f not in self.every():
                self.gone.discard(old)
                self.gone.add(name)

    def do_rm(self, name):
        with self.cv:
            if name not in self.held:
                self.gone.discard(name)
                return None
        r = self.run('rm', '--', './' + name)
        if 'error' in r:
            return r['error']
        with self.cv:
            self.took(r['list'])
            self.gone.discard(name)
            for f in self.files.values():
                if f.disc == name:
                    f.disc = None

    # ---- crash safety ----
    def journal(self):
        """Lists unwritten files, so they can be found again if this process is killed."""
        p = os.path.join(self.cache, 'unwritten.json')
        with open(p + '.new', 'w') as h:
            json.dump({f.path: f.cache for f in self.files.values() if f.dirty and not self.hidden(f)}, h)
        os.replace(p + '.new', p)

    def finish(self):
        """After unmounting: write what is left, or save it somewhere findable."""
        with self.cv:
            for f in [f for f in self.files.values() if self.hidden(f)]:
                del self.files[f.path]
                if f.disc:
                    self.gone.add(f.disc)
            self.flushing = self.final = True
            self.retry_at, self.error = 0, None
            fails, last = 0, None
            self.cv.notify_all()
            while (self.pending() or self.gone) and fails < 4:
                self.cv.wait(1)
                if self.error and self.retry_at != last:
                    fails, last = fails + 1, self.retry_at
            self.stopped = True
            self.retry_at = float('inf')
            self.cv.notify_all()
            left = [f for f in self.files.values() if f.dirty]
            failed = bool(left or self.gone or self.pending())
        dest = None
        if left:
            dest = rescue({f.path: f.cache for f in left})
            log('could not write everything; saved the files in', dest)
        return failed, dest


def rescue(items):
    dest = os.path.expanduser(datetime.datetime.now().strftime('~/mdstore-unsaved-%Y%m%d-%H%M%S'))
    for path, cache in items.items():
        p = os.path.join(dest, path.lstrip('/'))
        os.makedirs(os.path.dirname(p), exist_ok=True)
        shutil.copy2(cache, p)
    return dest


def make_operations(base, d, ready):
    class FS(base):
        use_ns = True

        def init(self, path):
            self.worker = threading.Thread(target=d.work, daemon=True)
            self.worker.start()
            ready()

        # -- helpers (call with d.cv held) --
        def contents(self, b):
            if b.tree is None:
                self.local(b)
                if b.tree is None:
                    fail(errno.EIO)

        def read_only(self, *paths):
            if any(d.bundle_at(p) for p in paths):
                fail(errno.EROFS)

        def unpack(self, f):
            b, name = f.member
            self.local(b)
            if f.fd is not None:   # someone else was quicker
                return
            d.seq += 1
            path = os.path.join(d.cache, f'm{d.seq}')
            try:
                with zipfile.ZipFile(b.cache) as z, z.open(name) as src, open(path, 'xb') as out:
                    shutil.copyfileobj(src, out)
                if os.path.getsize(path) != f.size:
                    raise ValueError('wrong size')
            except Exception as e:   # damaged archives raise all sorts of things
                log('could not unpack', f.path, repr(e))
                fail(errno.EIO)
            f.cache, f.fd = path, os.open(path, os.O_RDONLY)

        def file(self, path):
            b = d.bundle_at(path)
            if b:
                self.contents(b)
                name = path[len(b.path) + 1:]
                if name not in b.tree:
                    fail(errno.EISDIR if name in b.folders else errno.ENOENT)
                if name not in b.members:
                    b.members[name] = File(path, *b.tree[name])
                    b.members[name].member = (b, name)
                return b.members[name]
            f = d.files.get(path)
            if not f:
                fail(errno.EISDIR if path in d.dirs else errno.ENOENT)
            return f

        def check(self, path, ignore=None):
            """Refuses names the disc could not store."""
            try:
                path.encode()
            except UnicodeEncodeError:
                fail(errno.EINVAL)
            self.read_only(path)
            if os.path.dirname(path) not in d.dirs:
                fail(errno.ENOENT)
            if os.path.basename(path).startswith(HIDDEN):
                return
            n = disc_name(path)
            if n.count('/') != path.count('/') or any(p != p.strip() or not p.strip('.') or re.search(r'[\x00-\x1f\x7f\\]', p) for p in path[1:].split('/')) \
                    or os.path.basename(path).startswith(SWAP):
                fail(errno.EINVAL)
            if len(n) - 1 > 80:
                fail(errno.ENAMETOOLONG)
            if any(f is not ignore and f.path != path and disc_name(f.path) == n for f in d.every()):
                fail(errno.EEXIST)   # would clash once accents are simplified

        def local(self, f):
            """Waits until the contents are in the cache."""
            if f.member and f.fd is None:
                return self.unpack(f)
            while f.fd is None:
                if f.disc is None:
                    fail(errno.EIO)
                f.want, f.error = True, 0
                d.cv.notify_all()
                while f.want and f.fd is None:
                    if d.stopped:
                        fail(errno.EIO)
                    d.cv.wait(1)
                if f.fd is None and f.error:
                    fail(f.error)

        def blank(self, f):
            if f.fd is None:
                d.seq += 1
                f.cache = os.path.join(d.cache, f'w{d.seq}')
                f.fd = os.open(f.cache, os.O_RDWR | os.O_CREAT | os.O_EXCL, 0o600)
            else:
                os.ftruncate(f.fd, 0)
            f.size, f.packed = 0, False

        def touch(self, f):
            first = not f.dirty
            f.dirty, f.version, f.mtime = True, f.version + 1, time.time()
            self.changed()
            if first:
                d.journal()

        def changed(self):
            d.changed = time.time()
            d.cv.notify_all()

        def room(self, f, size):
            others = sum(d.cost(o) for o in d.files.values() if o.dirty and o is not f and not self_hidden(o))
            back = {n for n in d.gone} | {o.disc for o in d.files.values() if o.disc and (o.dirty or o is f)}
            if d.cost(f, size) + others > d.free + sum(d.stored.get(n, 0) + PER_FILE for n in back):
                fail(errno.ENOSPC)

        def handle(self, f):
            d.seq += 1
            d.handles[d.seq] = f
            f.opens += 1
            return d.seq

        def drop(self, f):
            """The file at this name is going away."""
            if f.disc:
                d.gone.add(f.disc)
            if f.fd is not None:
                os.close(f.fd)
                os.unlink(f.cache)
                f.fd = None
            f.version += 1
            f.dirty = False

        # -- metadata --
        def getattr(self, path, fh=None):
            with d.cv:
                me = {'st_uid': os.getuid(), 'st_gid': os.getgid()}
                b = None if path in d.dirs else d.bundle_at(path)
                if b:
                    self.contents(b)
                if path in d.dirs or b and path[len(b.path) + 1:] in b.folders:
                    return {**me, 'st_mode': stat.S_IFDIR | 0o755, 'st_nlink': 2, 'st_mtime': int(started * 1e9), 'st_ctime': int(started * 1e9), 'st_atime': int(started * 1e9)}
                f = d.handles[fh] if fh in d.handles else self.file(path)
                t = int(f.mtime * 1e9)
                return {**me, 'st_mode': stat.S_IFREG | 0o644, 'st_nlink': 1, 'st_size': f.size, 'st_blocks': (f.size + 511) // 512, 'st_mtime': t, 'st_ctime': t, 'st_atime': t}

        def readdir(self, path, fh):
            with d.cv:
                b = d.bundles.get(path) or d.bundle_at(path)
                names = [*d.dirs, *d.files]
                if b:
                    self.contents(b)
                    names = [f'{b.path}/{n}' for n in [*b.folders, *b.tree]]
                if path not in d.dirs and path not in names:
                    fail(errno.ENOENT)
                pre = path.rstrip('/') + '/'
                kids = [p[len(pre):] for p in names if p != '/' and p.startswith(pre) and '/' not in p[len(pre):]]
                return ['.', '..', *sorted(kids)]

        def statfs(self, path):
            with d.cv:
                b, waiting = 4096, sum(d.cost(f) for f in d.files.values() if f.dirty and not f.disc)
                free = max(0, d.free - waiting) // b
                return {'f_bsize': b, 'f_frsize': b, 'f_blocks': d.total // b, 'f_bfree': free, 'f_bavail': free, 'f_files': 254, 'f_ffree': max(0, MAX_FILES - len(d.every())), 'f_namemax': 80}

        def chmod(self, path, mode):
            return 0

        def chown(self, path, uid, gid):
            return 0

        def utimens(self, path, times=None):
            with d.cv:
                if path in d.files:
                    d.files[path].mtime = times[1] / 1e9 if times else time.time()
            return 0

        def listxattr(self, path):
            return []

        def getxattr(self, path, name, position=0):
            if path != '/' or name != XATTR:
                fail(errno.ENODATA)
            with d.cv:
                return json.dumps({'pending': [f.path for f in d.pending()], 'deleting': len(d.gone), 'busy': d.busy, 'error': d.error,
                                   'open': [f.path for f in d.files.values() if f.dirty and f.opens]}).encode()

        def setxattr(self, path, name, value, options, position=0):
            if path != '/' or name != XATTR:
                fail(errno.ENOTSUP)
            with d.cv:
                d.flushing, d.retry_at, d.error = value == b'flush', 0, None
                d.cv.notify_all()
            return 0

        # -- files --
        def create(self, path, mode, fi=None):
            with d.cv:
                self.check(path)
                if path in d.files:
                    fail(errno.EEXIST)
                if len(d.every()) >= MAX_FILES:
                    fail(errno.ENOSPC)
                f = File(path)
                self.room(f, 0)
                self.blank(f)
                d.files[path] = f
                self.touch(f)
                return self.handle(f)

        def open(self, path, flags):
            with d.cv:
                f = self.file(path)
                if f.member and flags & (os.O_ACCMODE | os.O_TRUNC) != os.O_RDONLY:
                    fail(errno.EROFS)
                if flags & os.O_TRUNC and flags & os.O_ACCMODE != os.O_RDONLY:
                    self.blank(f)
                    self.touch(f)
                return self.handle(f)

        def read(self, path, size, offset, fh):
            with d.cv:
                f = d.handles[fh]
                self.local(f)
                return os.pread(f.fd, size, offset)

        def write(self, path, data, offset, fh):
            with d.cv:
                f = d.handles[fh]
                self.local(f)
                if offset + len(data) > f.size:
                    self.room(f, offset + len(data))
                n = os.pwrite(f.fd, data, offset)
                f.size = max(f.size, offset + n)
                self.touch(f)
                return n

        def truncate(self, path, length, fh=None):
            with d.cv:
                self.read_only(path)
                f = d.handles[fh] if fh in d.handles else self.file(path)
                if length == 0:
                    self.blank(f)
                else:
                    self.local(f)
                    if length > f.size:
                        self.room(f, length)
                    os.ftruncate(f.fd, length)
                    f.size = length
                self.touch(f)
            return 0

        def fsync(self, path, datasync, fh):
            # Reaches the local cache only. Waiting for the disc would freeze every program that saves this way.
            with d.cv:
                f = d.handles.get(fh)
                if f and f.fd is not None:
                    os.fsync(f.fd)
            return 0

        def release(self, path, fh):
            with d.cv:
                f = d.handles.pop(fh)
                f.opens -= 1
                if f.dirty:
                    self.changed()
                if f.member and not f.opens and f.fd is not None:   # quick to unpack again
                    os.close(f.fd)
                    os.unlink(f.cache)
                    f.fd = None
            return 0

        def unlink(self, path):
            with d.cv:
                self.read_only(path)
                self.drop(self.file(path))
                del d.files[path]
                self.changed()
                d.journal()
            return 0

        def mkdir(self, path, mode):
            with d.cv:
                if os.path.basename(path).startswith('.Trash'):
                    fail(errno.EPERM)    # makes file managers delete instead of filling the disc with trash
                self.check(path)
                d.dirs.add(path)
            return 0

        def rmdir(self, path):
            with d.cv:
                self.read_only(path)
                if path in d.bundles or any(p.startswith(path + '/') for p in [*d.dirs, *d.files]):
                    fail(errno.ENOTEMPTY)
                d.dirs.discard(path)
            return 0

        def rename(self, old, new):
            with d.cv:
                if old == new:
                    return 0
                self.read_only(old, new)
                if old in d.files:
                    f = d.files[old]
                    if new in d.dirs:
                        fail(errno.EISDIR)
                    self.check(new, ignore=f)
                    if new in d.files:
                        self.drop(d.files[new])
                    d.files[new] = d.files.pop(old)
                    f.path = new
                elif old in d.dirs:
                    if new in d.files:
                        fail(errno.ENOTDIR)
                    if new in d.bundles or any(p.startswith(new + '/') for p in [*d.dirs, *d.files]):
                        fail(errno.ENOTEMPTY)
                    moves = {p: new + p[len(old):] for p in [*d.files, *d.bundles] if p == old or p.startswith(old + '/')}
                    self.check(new, ignore=d.bundles.get(old))
                    names = {disc_name(f.path) for f in d.every() if f.path not in moves}
                    for n in moves.values():
                        if len(disc_name(n)) - 1 > 80:
                            fail(errno.ENAMETOOLONG)
                        if disc_name(n) in names:
                            fail(errno.EEXIST)
                    for a, b in moves.items():
                        kind = d.bundles if a in d.bundles else d.files
                        kind[b] = kind.pop(a)
                        kind[b].path = b
                    d.dirs = {new + p[len(old):] if p == old or p.startswith(old + '/') else p for p in d.dirs}
                else:
                    fail(errno.ENOENT)
                self.changed()
                d.journal()
            return 0

    self_hidden = d.hidden
    started = time.time()
    return FS()


# ---- commands ----
def read_lock(path):
    try:
        with open(path) as h:
            l = json.load(h)
        os.kill(l['pid'], 0)
        return l
    except (OSError, ValueError, KeyError):
        return None


def die(msg):
    print(f'Error: {msg}', file=sys.stderr)
    sys.exit(1)


def notify(text):
    if shutil.which('notify-send') and not os.environ.get('MDSTORE_FAKE'):
        subprocess.run(['notify-send', 'MiniDisc', text], check=False, stderr=subprocess.DEVNULL)


def serve(a):
    """The background process behind a mount. Reports to its parent through stdout."""
    def tell(**k):
        try:
            print(json.dumps(k), flush=True)
        except OSError:
            pass
    os.environ.setdefault('FUSE_LIBRARY_NAME', 'fuse3')
    sys.path.insert(0, os.path.join(HERE, 'vendor'))
    try:
        import mfusepy
    except OSError as e:
        return tell(error=f'FUSE is not available: {e}')
    cache = tempfile.mkdtemp(prefix='mount-', dir=CACHE)
    d = Disc(cache, not a.no_verify)
    ok = False
    try:
        r = d.run('ls', check=False)
        if 'error' in r:
            return tell(error=r['error']['message'])
        if not r['list']['writable']:
            log('write-protected disc: mounting read-only')
        d.load(r['list'])
        with open(a.lock, 'w') as h:
            json.dump({'pid': os.getpid(), 'mountpoint': a.folder}, h)
        ops = make_operations(mfusepy.Operations, d, lambda: tell(ready=len(d.every())))
        class FUSE(mfusepy.FUSE):
            def rename_fuse_3(self, old, new, flags):
                if flags & 2:     # RENAME_EXCHANGE; programs fall back when it is refused
                    fail(errno.EINVAL)
                return self.rename_fuse_2(old, new)
        FUSE(ops, a.folder, foreground=True, fsname='mdstore', subtype='mdstore', ro=not r['list']['writable'])
        failed, dest = d.finish()
        ops.worker.join()
        if failed:
            notify(f'Could not write everything to the disc. Unsaved files are in {dest}' if dest else 'Some renames or deletions did not reach the disc')
        elif d.wrote:
            notify('Everything is written. The disc can be removed.')
        with open(a.lock + '.result', 'w') as h:
            json.dump({'failed': failed, 'saved': dest, 'error': d.error}, h)
        ok = True
    except RuntimeError as e:
        tell(error=f'Mounting failed (code {e}). Details: {os.path.join(CACHE, "mount.log")}')
        ok = True
    finally:
        if ok or not d.files:
            shutil.rmtree(cache, ignore_errors=True)
        try:
            os.unlink(a.lock)
        except OSError:
            pass


def mount(a):
    l = read_lock(a.lock)
    if l:
        die(f"Already mounted at {l['mountpoint']}")
    made = not os.path.isdir(a.folder)
    os.makedirs(a.folder, exist_ok=True)
    if os.listdir(a.folder):
        die(f'{a.folder} is not empty')
    os.makedirs(CACHE, mode=0o700, exist_ok=True)
    for c in sorted(os.listdir(CACHE)):    # left behind by a crash
        c = os.path.join(CACHE, c)
        if not os.path.isdir(c):
            continue
        try:
            with open(os.path.join(c, 'unwritten.json')) as h:
                items = {k: v for k, v in json.load(h).items() if os.path.exists(v)}
        except (OSError, ValueError):
            items = {}
        if items:
            print(f'The last mount ended before {len(items)} file(s) reached the disc. They are now in {rescue(items)}')
        shutil.rmtree(c)
    print('Reading the disc...', flush=True)
    with open(os.path.join(CACHE, 'mount.log'), 'w') as err:
        p = subprocess.Popen([sys.executable, os.path.abspath(__file__), 'serve', *sys.argv[2:-1 if a.given else None], a.folder],
                             stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=err, text=True, start_new_session=True, cwd='/')
    try:
        r = json.loads(p.stdout.readline())
    except ValueError:
        r = {'error': f'Mounting failed. Details: {os.path.join(CACHE, "mount.log")}'}
    if 'error' in r:
        if made:
            os.rmdir(a.folder)
        die(r['error'])
    print(f"Mounted at {a.folder} ({r['ready']} files)\nRun 'mdstore umount' before removing the disc.")


def status_of(l):
    return json.loads(os.getxattr(l['mountpoint'], XATTR))


def describe(s):
    b = s['busy']
    n = len(s['pending']) + s['deleting']
    now = f"{b['action']} {b['name'][1:]}{' %d%%' % b['percent'] if 'percent' in b else ''}" if b else None
    return ', '.join(x for x in [now, f"{n} change{'s' if n != 1 else ''} waiting" if n else None] if x) or 'Everything is on the disc'


def status(a):
    l = read_lock(a.lock) or die('Not mounted')
    try:
        s = status_of(l)
    except OSError:
        return print('Unmounted, still writing to the disc. Do not remove it yet.')
    print(f"Mounted at {l['mountpoint']}\n{describe(s)}")
    if s['error']:
        print(f"Last problem: {s['error']} (will try again)")


def umount(a):
    l = read_lock(a.lock) or die('Not mounted')
    m, tty, shown = l['mountpoint'], sys.stdout.isatty(), None
    try:
        os.setxattr(m, XATTR, b'flush')
        while True:
            s = status_of(l)
            if not (s['pending'] or s['deleting'] or s['busy']):
                break
            if s['error'] and not s['busy'] and not a.force:
                os.setxattr(m, XATTR, b'')
                die(f"{s['error']}. Still mounted, nothing is lost. Fix it and try again, or use --force to unmount and keep the unwritten files in your home folder.")
            if s['error'] and a.force:
                break
            if s['open'] and len(s['open']) == len(s['pending']) and not s['busy']:
                os.setxattr(m, XATTR, b'')
                die(f"Still open in another program: {s['open'][0][1:]}")
            t = describe(s)
            if t != shown and (tty or not shown or t.split('%')[0][:20] != shown.split('%')[0][:20]):
                print(f'\r\x1b[K{t}' if tty else t, end='' if tty else '\n', flush=True)
                shown = t
            time.sleep(0.3)
        if tty and shown:
            print()
        r = subprocess.run(['fusermount3', '-u', m], capture_output=True, text=True)
        if r.returncode:
            os.setxattr(m, XATTR, b'')
            die('A program is still using the folder. Close it (or cd out of it) and try again.' if 'busy' in r.stderr.lower() else r.stderr.strip())
    except KeyboardInterrupt:
        os.setxattr(m, XATTR, b'')
        die('Stopped waiting. Still mounted.')
    except OSError:
        print('Already unmounted, waiting for the last writes...')
    while read_lock(a.lock):
        time.sleep(0.1)
    try:
        with open(a.lock + '.result') as h:
            r = json.load(h)
        os.unlink(a.lock + '.result')
    except (OSError, ValueError):
        r = {'failed': True, 'saved': None, 'error': 'the background process ended early'}
    if r['failed']:
        die(f"Not everything reached the disc: {r['error']}" + (f"\nThe unwritten files are in {r['saved']}" if r['saved'] else ''))
    print('Unmounted. The disc can be removed.')


if __name__ == '__main__':
    p = argparse.ArgumentParser()
    p.add_argument('command', choices=['mount', 'umount', 'status', 'serve'])
    p.add_argument('--lock', required=True)
    p.add_argument('--no-verify', action='store_true')
    p.add_argument('--force', action='store_true')
    p.add_argument('folder', nargs='?')
    a = p.parse_args()
    a.given = a.folder is not None
    a.folder = a.folder or os.path.expanduser('~/MiniDisc')
    signal.signal(signal.SIGHUP, signal.SIG_IGN) if a.command == 'serve' else None
    {'mount': mount, 'umount': umount, 'status': status, 'serve': serve}[a.command](a)
