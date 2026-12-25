'use strict';
// On-disc format. See README.md ("Format") - keep the two in sync.
const crypto = require('crypto');
const zlib = require('zlib');

const BLOCK = 2112;           // user bytes in one MiniDisc sector of an LP2 track (11 frames x 192)
const FRAME = 192;
const HEAD = 16;              // magic(2) version(1) type(1) index(4) fileId(4) crc32(4)
const PAYLOAD = BLOCK - HEAD;
const HEADER = 0, DATA = 1, PARITY = 2;
const K_MAX = 200, M_MIN = 8, M_MAX = 32, PARITY_RATIO = 0.12;

// ---- GF(256) ----
const EXP = new Uint8Array(512), LOG = new Uint8Array(256);
for (let i = 0, x = 1; i < 255; i++) { EXP[i] = EXP[i + 255] = x; LOG[x] = i; x <<= 1; if (x & 256) x ^= 0x11d; }
const mul = (a, b) => (a && b ? EXP[LOG[a] + LOG[b]] : 0);
const inv = a => EXP[255 - LOG[a]];
const ROWS = Array.from({ length: 256 }, (_, a) => Uint8Array.from({ length: 256 }, (_, b) => mul(a, b)));
// Cauchy matrix: every square submatrix is invertible, so any m losses per group are recoverable.
const coef = (row, col) => inv((255 - row) ^ col);
function addMul(dst, src, c) {
    if (!c) return;
    const t = ROWS[c];
    for (let i = 0; i < PAYLOAD; i++) dst[i] ^= t[src[i]];
}

function layout(dataBlocks) {
    const groups = Math.max(1, Math.ceil(dataBlocks / K_MAX));
    const k = Math.ceil(dataBlocks / groups);
    const m = Math.min(M_MAX, Math.max(M_MIN, Math.ceil(k * PARITY_RATIO)));
    return { groups, m };
}

function writeBlock(out, pos, type, index, fileId, payload) {
    const b = out.subarray(pos * BLOCK, (pos + 1) * BLOCK);
    b[0] = 0x4d; b[1] = 0x44; b[2] = 1; b[3] = type;
    b.writeUInt32LE(index, 4); b.writeUInt32LE(fileId, 8); b.writeUInt32LE(0, 12);
    if (payload) b.set(payload, HEAD);
    b.writeUInt32LE(zlib.crc32(b), 12);
}

function parseBlock(b) {
    if (b[0] !== 0x4d || b[1] !== 0x44 || b[2] !== 1 || b[3] > PARITY) return null;
    const crc = b.readUInt32LE(12);
    const copy = Buffer.from(b); copy.writeUInt32LE(0, 12);
    if (zlib.crc32(copy) !== crc) return null;
    return { type: b[3], index: b.readUInt32LE(4), fileId: b.readUInt32LE(8), payload: copy.subarray(HEAD) };
}

const sha256 = b => crypto.createHash('sha256').update(b).digest('hex');

function encode(content, { name, mtime = Date.now(), compress = false }) {
    let stored = content, enc = 'raw';
    if (compress && content.length) {
        const z = zlib.gzipSync(content, { level: 6 });
        if (z.length < content.length * 0.98) { stored = z; enc = 'gzip'; }
    }
    const n = Math.max(1, Math.ceil(stored.length / PAYLOAD));
    const { groups, m } = layout(n);
    const meta = Buffer.from(JSON.stringify({
        name, size: content.length, mtime: Math.round(mtime), sha256: sha256(content),
        enc, stored: stored.length, blocks: n, groups, parity: m,
    }));
    if (meta.length > PAYLOAD) throw new Error(`File name too long: ${name}`);
    const headPayload = Buffer.alloc(PAYLOAD); headPayload.set(meta);
    const fileId = crypto.randomBytes(4).readUInt32LE(0);

    // header | data | header | parity | header (+1 header if needed to keep the block count even)
    const total = 3 + n + groups * m, blocks = total + (total % 2);
    const out = Buffer.alloc(blocks * BLOCK);
    const parity = Array.from({ length: groups * m }, () => Buffer.alloc(PAYLOAD));
    let pos = 0;
    writeBlock(out, pos++, HEADER, 0, fileId, headPayload);
    const buf = Buffer.alloc(PAYLOAD);
    for (let i = 0; i < n; i++) {
        buf.fill(0); stored.copy(buf, 0, i * PAYLOAD, Math.min(stored.length, (i + 1) * PAYLOAD));
        writeBlock(out, pos++, DATA, i, fileId, buf);
        const g = i % groups, col = Math.floor(i / groups);
        for (let r = 0; r < m; r++) addMul(parity[r * groups + g], buf, coef(r, col));
    }
    writeBlock(out, pos++, HEADER, 0, fileId, headPayload);
    parity.forEach((p, i) => writeBlock(out, pos++, PARITY, i, fileId, p));
    while (pos < blocks) writeBlock(out, pos++, HEADER, 0, fileId, headPayload);
    return out;
}

function solve(A, B) { // Gauss-Jordan over GF(256); A is e x e, B is an array of e payload buffers
    const e = A.length;
    for (let c = 0; c < e; c++) {
        let p = c; while (p < e && !A[p][c]) p++;
        if (p === e) throw new Error('internal: singular matrix');
        [A[c], A[p]] = [A[p], A[c]]; [B[c], B[p]] = [B[p], B[c]];
        const iv = inv(A[c][c]);
        for (let j = 0; j < e; j++) A[c][j] = mul(A[c][j], iv);
        const t = ROWS[iv]; for (let i = 0; i < PAYLOAD; i++) B[c][i] = t[B[c][i]];
        for (let r = 0; r < e; r++) {
            const f = A[r][c];
            if (r === c || !f) continue;
            for (let j = 0; j < e; j++) A[r][j] ^= mul(f, A[c][j]);
            addMul(B[r], B[c], f);
        }
    }
    return B;
}

class DamagedError extends Error {}

function decode(raw) {
    raw = Buffer.from(raw.buffer, raw.byteOffset, raw.length);
    // Blocks identify themselves, so lost or shifted sectors only cost the blocks they hit.
    const found = new Map(); // fileId -> {meta, data, parity}
    for (let o = 0; o + BLOCK <= raw.length;) {
        const b = parseBlock(raw.subarray(o, o + BLOCK));
        if (!b) { o += FRAME; continue; }
        o += BLOCK;
        if (!found.has(b.fileId)) found.set(b.fileId, { meta: null, data: new Map(), parity: new Map() });
        const f = found.get(b.fileId);
        if (b.type === DATA) f.data.set(b.index, b.payload);
        else if (b.type === PARITY) f.parity.set(b.index, b.payload);
        else if (!f.meta) {
            const end = b.payload.indexOf(0);
            f.meta = JSON.parse(b.payload.subarray(0, end < 0 ? undefined : end).toString('utf8'));
        }
    }
    const f = [...found.values()].filter(x => x.meta).sort((a, b) => b.data.size - a.data.size)[0];
    if (!f) throw new DamagedError('No readable mdstore header in this track');
    const { meta, data, parity } = f, { blocks: n, groups, parity: m } = meta;
    if (![n, groups, m, meta.size, meta.stored].every(Number.isSafeInteger) || n < 1 || n > 200000 || groups < 1 || m < 0 || m > M_MAX
        || Math.ceil(n / groups) > 255 - M_MAX || meta.stored > n * PAYLOAD) throw new DamagedError('Invalid mdstore header');

    let repaired = 0;
    for (let g = 0; g < groups; g++) {
        const missing = [];
        for (let i = g; i < n; i += groups) if (!data.has(i)) missing.push(i);
        if (!missing.length) continue;
        const rows = [];
        for (let r = 0; r < m && rows.length < missing.length; r++) if (parity.has(r * groups + g)) rows.push(r);
        if (rows.length < missing.length) throw new DamagedError(`Too damaged to repair: ${missing.length} blocks lost in one group, ${rows.length} recovery blocks readable`);
        const B = rows.map(r => {
            const s = Buffer.from(parity.get(r * groups + g));
            for (let i = g; i < n; i += groups) if (data.has(i)) addMul(s, data.get(i), coef(r, (i - g) / groups));
            return s;
        });
        const A = rows.map(r => Uint8Array.from(missing, i => coef(r, (i - g) / groups)));
        solve(A, B).forEach((p, j) => data.set(missing[j], p));
        repaired += missing.length;
    }
    const stored = Buffer.alloc(meta.stored);
    for (let i = 0; i < n; i++) data.get(i).copy(stored, i * PAYLOAD);
    const content = meta.enc === 'gzip' ? zlib.gunzipSync(stored, { maxOutputLength: Math.max(1, meta.size) }) : stored;
    if (content.length !== meta.size || sha256(content) !== meta.sha256) throw new DamagedError('Checksum mismatch after decoding');
    return { meta, content, repaired };
}

// ---- track titles: "<name>*<size in base 36>", with a / after the name of a bundle ----
const TITLE_NAME_MAX = 80;
const isData = title => /^.+\*[0-9a-z]+$/.test(title || '');
function toTitleName(name) {
    let s = name.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/[^A-Za-z0-9 ._\-/()&'+!#$%,=@]/gu, '_');
    if (s.length > TITLE_NAME_MAX) {
        const tag = '~' + sha256(Buffer.from(name)).slice(0, 4), ext = (/\.[^./]{1,8}$/.exec(s) || [''])[0];
        s = s.slice(0, TITLE_NAME_MAX - tag.length - ext.length) + tag + ext;
    }
    return s;
}
const makeTitle = (name, size, bundle) => `${toTitleName(name)}${bundle ? '/' : ''}*${size.toString(36)}`;
function parseTitle(title) {
    if (!isData(title)) return null;
    const i = title.lastIndexOf('*');
    const [, name, slash] = /^(.*?)(\/?)$/.exec(title.slice(0, i)), size = parseInt(title.slice(i + 1), 36);
    return !name ? null : slash ? { name, size, bundle: true } : { name, size };
}
// Names come from the disc, so never trust them as paths.
function cleanPath(name) {
    const parts = String(name).replace(/\\/g, '/').split('/').map(p => p.replace(/[\x00-\x1f\x7f]/g, '_').trim()).filter(p => p && p !== '.' && p !== '..');
    if (!parts.length) throw new Error('Empty file name');
    return parts.join('/');
}

module.exports = { BLOCK, FRAME, PAYLOAD, encode, decode, makeTitle, parseTitle, toTitleName, cleanPath, sha256, DamagedError };
