'use strict';
// Just enough ZIP for bundles: many files in one track, readable by any other program too.
const zlib = require('zlib');
const { cleanPath } = require('./codec.cjs');
const LOCAL = 0x04034b50, CENTRAL = 0x02014b50, END = 0x06054b50, UTF8 = 0x800, STORE = 0, DEFLATE = 8;
const MAX_FILES = 65000, MAX_SIZE = 1e9; // of one file, unpacked

function dosTime(ms) {
    const d = new Date(Math.min(Math.max(ms, new Date(1980, 0, 1).getTime()), new Date(2107, 0, 1).getTime()));
    return [(d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1), ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate()];
}

/** files: [{ name, data, mtime }]. Each is compressed on its own, and only if that helps. */
function pack(files, compress) {
    if (files.length > MAX_FILES) throw new Error('Too many files for one bundle');
    const parts = [], central = [];
    let at = 0;
    for (const { name, data, mtime } of files) {
        const n = Buffer.from(name), z = compress && data.length ? zlib.deflateRawSync(data, { level: 6 }) : null;
        const small = z && z.length < data.length * 0.98, body = small ? z : data;
        const [time, date] = dosTime(mtime);
        const extra = Buffer.alloc(9); // the exact time, in UTC
        extra.writeUInt16LE(0x5455, 0); extra.writeUInt16LE(5, 2); extra[4] = 1; extra.writeInt32LE(Math.min(Math.max(Math.floor(mtime / 1000), 0), 0x7fffffff), 5);
        const common = Buffer.alloc(26); // the part that both headers share
        [20, UTF8, small ? DEFLATE : STORE, time, date].forEach((v, i) => common.writeUInt16LE(v, i * 2));
        [zlib.crc32(data), body.length, data.length].forEach((v, i) => common.writeUInt32LE(v, 10 + i * 4));
        common.writeUInt16LE(n.length, 22); common.writeUInt16LE(extra.length, 24);
        const sig = Buffer.alloc(4); sig.writeUInt32LE(LOCAL);
        parts.push(sig, common, n, extra, body);
        const head = Buffer.alloc(6); head.writeUInt32LE(CENTRAL); head.writeUInt16LE(20, 4);
        const tail = Buffer.alloc(14); tail.writeUInt32LE(at, 10); // no comment, disk 0, no attributes
        central.push(head, common, tail, n, extra);
        at += 30 + n.length + extra.length + body.length;
    }
    const dir = Buffer.concat(central), end = Buffer.alloc(22);
    end.writeUInt32LE(END); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10); end.writeUInt32LE(dir.length, 12); end.writeUInt32LE(at, 16);
    return Buffer.concat([...parts, dir, end]);
}

/** Lists the files as [{ name, size, mtime, ... }]. Names that are not plain relative paths are left out. */
function index(zip) {
    try {
        let end = zip.length - 22;
        while (end >= 0 && zip.readUInt32LE(end) !== END) end--;
        if (end < 0) throw new Error('no end');
        const out = new Map();
        let p = zip.readUInt32LE(end + 16);
        for (let left = zip.readUInt16LE(end + 10); left--;) {
            if (zip.readUInt32LE(p) !== CENTRAL) throw new Error('bad entry');
            const [nameLen, extraLen, commentLen] = [28, 30, 32].map(o => zip.readUInt16LE(p + o));
            const e = { name: zip.toString('utf8', p + 46, p + 46 + nameLen), size: zip.readUInt32LE(p + 24), mtime: 0,
                method: zip.readUInt16LE(p + 10), crc: zip.readUInt32LE(p + 16), stored: zip.readUInt32LE(p + 20), at: zip.readUInt32LE(p + 42) };
            for (let x = p + 46 + nameLen, stop = x + extraLen; x + 4 <= stop; x += 4 + zip.readUInt16LE(x + 2)) {
                if (zip.readUInt16LE(x) === 0x5455 && zip[x + 4] & 1) e.mtime = zip.readInt32LE(x + 5) * 1000;
            }
            p += 46 + nameLen + extraLen + commentLen;
            if (!e.name.endsWith('/') && plain(e.name) && e.size <= MAX_SIZE && !out.has(e.name)) out.set(e.name, e);
        }
        // Where one name is both a file and a folder, the folder wins.
        for (const n of [...out.keys()]) for (let i = n.indexOf('/'); i > 0; i = n.indexOf('/', i + 1)) out.delete(n.slice(0, i));
        return [...out.values()];
    } catch { throw new Error('This bundle can’t be read'); }
}
function plain(name) { try { return cleanPath(name) === name; } catch { return false; } }

function extract(zip, e) {
    const start = e.at + 30 + zip.readUInt16LE(e.at + 26) + zip.readUInt16LE(e.at + 28), body = zip.subarray(start, start + e.stored);
    if (e.method !== STORE && e.method !== DEFLATE) throw new Error(`Unknown compression in ${e.name}`);
    const data = e.method === DEFLATE ? zlib.inflateRawSync(body, { maxOutputLength: Math.max(1, e.size) }) : body;
    if (data.length !== e.size || zlib.crc32(data) !== e.crc) throw new Error(`${e.name} is damaged`);
    return data;
}

module.exports = { pack, index, extract };
