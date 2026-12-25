const test = require('node:test'), assert = require('node:assert'), { NetMDDevice } = require('../lib/device.cjs');
// Behaves like an MZ-N510: a write that is not closed leaves it busy until leaveSecureSession.
function player({ state = 'ready', rejectTitle = false, stuck = false } = {}) {
    const p = { state, log: [] }, d = new NetMDDevice(); d.patience = 400;
    d.iface = {
        async sessionKeyForget() { p.log.push('forget'); throw new Error('Rejected - 00'); }, // no key: must not stop the rest
        async leaveSecureSession() { p.log.push('leave'); if (!stuck) p.state = 'ready'; },
        async release() { p.log.push('release'); },
        async setTrackTitle(i, title) { p.log.push('title ' + title); if (rejectTitle) throw new Error('Rejected - 0a18'); },
    };
    d.netmd = {
        Wireformat: {}, MDTrack: class { constructor(title) { this.title = title; } },
        async getDeviceStatus() { return { state: p.state }; },
        async download(iface, t) { assert.equal(p.state, 'ready'); p.log.push('data'); p.state = 'unknown'; await iface.setTrackTitle(3, t.title); p.state = 'ready'; return [3]; },
    };
    return { p, d };
}
const write = d => d.write('a*1', Buffer.alloc(10), () => {});
test('writes', async () => { const { p, d } = player(); assert.equal(await write(d), 3); assert.deepEqual(p.log, ['data', 'title a*1']); });
test('a refused name leaves the player usable', async () => {
    const { p, d } = player({ rejectTitle: true });
    await assert.rejects(write(d), e => e.code === 'refused' && /no room for more names/.test(e.message));
    assert.equal(p.state, 'ready'); assert.deepEqual(p.log.slice(-3), ['forget', 'leave', 'release']);
});
test('frees a player left busy by an earlier write', async () => { const { p, d } = player({ state: 'unknown' }); assert.equal(await write(d), 3); assert(p.log.indexOf('leave') < p.log.indexOf('data')); });
test('gives up on a player that stays busy', async () => { const { p, d } = player({ state: 'unknown', stuck: true }); await assert.rejects(write(d), /stays busy/); assert(!p.log.includes('data')); });
test('a short wait is left alone', async () => { const { p, d } = player({ state: 'unknown' }); setTimeout(() => { p.state = 'ready'; }, 15); await write(d); assert(!p.log.includes('leave')); });
