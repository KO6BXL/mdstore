const test = require('node:test'), assert = require('node:assert'), crypto = require('crypto');
const c = require('../lib/codec.cjs');
const rnd = n => crypto.randomBytes(n);
for (const n of [0, 1, 2095, 2096, 2097, 100000, 1500000]) test(`round trip ${n}`, () => {
    const d = rnd(n), r = c.decode(c.encode(d, { name: 'a/b.bin' }));
    assert(r.content.equals(d)); assert.equal(r.repaired, 0); assert.equal(r.meta.name, 'a/b.bin');
});
test('block count is even', () => { for (let i = 0; i < 6; i++) assert.equal(c.encode(rnd(i * 2096), { name: 'x' }).length / c.BLOCK % 2, 0); });
test('compresses text', () => { const d = Buffer.from('hello '.repeat(50000)); const e = c.encode(d, { name: 'x', compress: true }); assert(e.length < 40000); assert(c.decode(e).content.equals(d)); });
test('compresses only when asked, and only if it helps', () => {
    assert.equal(c.decode(c.encode(Buffer.from('hello '.repeat(50000)), { name: 'x' })).meta.enc, 'raw');
    assert.equal(c.decode(c.encode(rnd(50000), { name: 'x', compress: true })).meta.enc, 'raw');
});
test('repairs a burst, including the first header', () => {
    const d = rnd(1 << 20), e = c.encode(d, { name: 'x' }); e.fill(0x55, 0, 50 * c.BLOCK);
    const r = c.decode(e); assert(r.content.equals(d)); assert.equal(r.repaired, 49);
});
test('repairs scattered single-byte damage', () => {
    const d = rnd(1 << 20), e = c.encode(d, { name: 'x' }); for (let i = 5; i < e.length / c.BLOCK; i += 13) e[i * c.BLOCK + 700] ^= 1;
    assert(c.decode(e).content.equals(d));
});
test('survives missing and shifted sectors', () => {
    const d = rnd(500000), e = c.encode(d, { name: 'x' });
    const cut = Buffer.concat([e.subarray(0, 40 * c.BLOCK), rnd(384), e.subarray(45 * c.BLOCK)]);
    assert(c.decode(cut).content.equals(d));
});
test('refuses to return wrong data when too damaged', () => {
    const e = c.encode(rnd(1 << 20), { name: 'x' }); e.fill(0, 0, 200 * c.BLOCK);
    assert.throws(() => c.decode(e), c.DamagedError);
});
test('rejects random noise', () => assert.throws(() => c.decode(rnd(50000)), c.DamagedError));
test('titles and paths', () => {
    assert.deepEqual(c.parseTitle(c.makeTitle('docs/résumé.pdf', 12345)), { name: 'docs/resume.pdf', size: 12345 });
    assert.equal(c.parseTitle('LP:Some Song'), null); assert.equal(c.parseTitle('/*5'), null);
    assert.deepEqual(c.parseTitle(c.makeTitle('a/' + 'x'.repeat(90), 5, true)), { name: c.toTitleName('a/' + 'x'.repeat(90)), size: 5, bundle: true });
    const long = 'x'.repeat(200); assert.notEqual(c.toTitleName(long + '1.jpg'), c.toTitleName(long + '2.jpg'));
    assert.equal(c.cleanPath('../../etc/passwd'), 'etc/passwd'); assert.throws(() => c.cleanPath('../..'));
});
