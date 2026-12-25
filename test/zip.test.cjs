const test = require('node:test'), assert = require('node:assert'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const zip = require('../lib/zip.cjs');
const image = fs.readFileSync(path.join(__dirname, 'fixtures/blue-marble.jpg')), text = Buffer.from('hello '.repeat(9000));
const files = [['blue-marble.jpg', image], ['süb/é.txt', text], ['empty', Buffer.alloc(0)]].map(([name, data]) => ({ name, data, mtime: 1.6e12 }));
for (const compress of [true, false]) test(`zip round trip, compress ${compress}`, () => {
    const z = zip.pack(files, compress), list = zip.index(z);
    assert.deepEqual(list.map(e => [e.name, e.size, e.mtime]), files.map(f => [f.name, f.data.length, 1.6e12]));
    list.forEach((e, i) => assert(zip.extract(z, e).equals(files[i].data)));
    assert.equal(z.length < image.length + text.length, compress);
});
test('zip: unsafe and double names are left out', () => {
    const names = ['../up', '/abs', 'a/../b', 'a\\b', 'dir/', 'ok', 'ok', 'f', 'f/inside', ''];
    assert.deepEqual(zip.index(zip.pack(names.map(name => ({ name, data: text, mtime: 0 })), true)).map(e => e.name), ['ok', 'f/inside']);
});
test('zip: damage is noticed', () => {
    const z = zip.pack(files, true), [e] = zip.index(z); z[200] ^= 1; assert.throws(() => zip.extract(z, e), /damaged/);
    for (const b of [Buffer.alloc(0), Buffer.alloc(500), crypto.randomBytes(5000), z.subarray(0, 9000), z.subarray(9000)]) assert.throws(() => { for (const x of zip.index(b)) zip.extract(b, x); });
});
test('zip: a file cannot unpack to more than it claims', () => {
    const z = zip.pack([{ name: 'a', data: Buffer.alloc(5e6), mtime: 0 }], true), [e] = zip.index(z); assert.throws(() => zip.extract(z, { ...e, size: 1000 }));
});
