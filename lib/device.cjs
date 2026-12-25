'use strict';
const fs = require('fs'), path = require('path');
const { BLOCK } = require('./codec.cjs');
const SECTOR_SECONDS = 704 / 11025;    // SP playing time of one sector
const toBlocks = t => Math.floor(t / 512 / SECTOR_SECONDS);
const blocksIn = seconds => Math.round(seconds / SECTOR_SECONDS / 2); // LP2 tracks play for twice as long

class NetMDDevice {
    static async open() {
        const { WebUSB } = require('usb');
        const netmd = require('netmd-js');
        let iface;
        try {
            iface = await netmd.openNewDevice(new WebUSB({ allowedDevices: netmd.DevicesIds, deviceTimeout: 1000000 }));
        } catch (e) {
            if (/BUSY/i.test(String(e.message))) throw new Error('The player is in use by another program');
            if (/ACCESS/i.test(String(e.message))) throw new Error('No permission to use the player over USB');
            throw e;
        }
        if (!iface) throw new Error('No NetMD player found. Is it plugged in, with a disc and battery?');
        const d = new NetMDDevice();
        Object.assign(d, { netmd, iface, name: iface.netMd.getDeviceName(), sm: null });
        const st = await netmd.getDeviceStatus(iface);
        if (!st.discPresent) throw new Error('No disc in the player');
        return d;
    }
    async list() {
        const c = await this.netmd.listContent(this.iface);
        return {
            device: this.name, title: c.title, writable: c.writable && !c.writeProtected,
            freeBlocks: toBlocks(c.left), totalBlocks: toBlocks(c.total),
            tracks: this.netmd.getTracks(c).sort((a, b) => a.index - b.index).map(t => ({ index: t.index, title: t.title || '', seconds: Math.round(t.duration / 512) })),
        };
    }
    async write(title, data, onProgress) {
        const { Worker } = require('worker_threads');
        const { makeGetAsyncPacketIteratorOnWorkerThread } = require('netmd-js/dist/node-encrypt-worker');
        const w = new Worker(path.join(path.dirname(require.resolve('netmd-js')), 'node-encrypt-worker.js'));
        const ab = new Uint8Array(data).buffer; // own copy: it is transferred to the worker
        const failed = new Promise((_, rej) => w.once('error', rej));
        try {
            const t = new this.netmd.MDTrack(title, this.netmd.Wireformat.lp2, ab, 0x400, '', makeGetAsyncPacketIteratorOnWorkerThread(w));
            const [index] = await Promise.race([failed, this.netmd.download(this.iface, t, p => onProgress(p.writtenBytes, p.totalBytes))]);
            return index;
        } finally { await w.terminate(); }
    }
    async read(index, onProgress, cancelled = () => false) {
        const { ExploitStateManager, AtracRecovery, getBestSuited } = require('netmd-exploits');
        if (!this.sm) this.sm = await ExploitStateManager.create(this.iface, await this.iface.factory());
        const cls = getBestSuited(AtracRecovery, this.sm.device);
        if (!cls) throw new Error(`Reading data back is not supported on this player (${this.sm.device.versionCode})`);
        const ex = await this.sm.require(cls);
        // The library steps back in time to find its place, and hangs on a time before the start of a short track.
        if (!this.seekGuard) {
            const seek = this.iface.gotoTime.bind(this.iface);
            this.iface.gotoTime = (t, h = 0, m = 0, s = 0, f = 0) => (h < 0 || m < 0 || s < 0 ? seek(t, 0, 0, 0, 0) : seek(t, h, m, s, f));
            this.seekGuard = true;
        }
        const tries = new Map();
        let chunks, ranges, restart;
        const handleBadSector = async addr => {
            const [hi, lo] = addr.split('.').map(x => parseInt(x, 16)), logical = hi * 32 + lo;
            const n = (tries.get(addr) || 0) + 1; tries.set(addr, n);
            // Retry a bad sector a few times, then take it as it is: the format can repair it.
            if (n > 2 && ranges.some(([a, b]) => logical >= a && logical <= b)) return 'yieldanyway';
            // Nothing read yet means the player is in the wrong place, and has no earlier sector to line up with.
            if (!chunks.length) { restart = true; return 'abort'; }
            return 'reload';
        };
        try {
            for (let attempt = 1; ; attempt++) {
                chunks = []; ranges = []; restart = false;
                let failure = null;
                try {
                    for await (const c of ex.downloadTrackGenerator(index, p => { if (p.action === 'READ') onProgress(p.read, p.total); },
                        { writeHeader: false, handleBadSector, shouldCancelImmediately: cancelled })) {
                        if (c.type === 'callMetadata') ranges = JSON.parse(c.textChunk).thisTrackSectorRanges;
                        if (c.type === 'audioData') chunks.push(c.chunk);
                    }
                } catch (e) { failure = e; }
                await ex.finishDownload();
                if (cancelled()) throw new Error('Cancelled');
                if (!failure && !restart) break;
                if (process.env.MDSTORE_DEBUG) console.error(`read attempt ${attempt} failed:`, failure ? failure.message : 'started in the wrong place');
                if (attempt === 5) throw failure || new Error('The player could not find the start of the file');
                await this.iface.stop();
                await new Promise(r => setTimeout(r, 1000));
            }
        } finally {
            await this.sm.unload(cls);
        }
        return Buffer.concat(chunks);
    }
    async rename(index, title) { await this.iface.setTrackTitle(index, title); }
    async erase(index) { await this.iface.eraseTrack(index); }
    async format() { await this.iface.eraseDisc(); }
}

// Simulated disc for tests and for trying the GUI: MDSTORE_FAKE=/some/dir
class FakeDevice {
    static async open() {
        const d = new FakeDevice(); d.dir = process.env.MDSTORE_FAKE; d.db = path.join(d.dir, 'toc.json'); d.flaky(0);
        fs.mkdirSync(d.dir, { recursive: true });
        d.toc = fs.existsSync(d.db) ? JSON.parse(fs.readFileSync(d.db)) : { next: 1, tracks: [] };
        d.delay = Number(process.env.MDSTORE_FAKE_DELAY || 0);
        return d;
    }
    save() { fs.writeFileSync(this.db, JSON.stringify(this.toc)); }
    async list() {
        const total = 75000, used = this.toc.tracks.reduce((a, t) => a + t.blocks, 0);
        return { device: 'Simulated player', title: '', writable: true, freeBlocks: total - used, totalBlocks: total,
            tracks: this.toc.tracks.map((t, index) => ({ index, title: t.title, seconds: Math.round(t.blocks * SECTOR_SECONDS * 2) })) };
    }
    async step(total, cb) { for (let i = 0; i <= 10; i++) { cb(Math.round(total * i / 10), total); if (this.delay) await new Promise(r => setTimeout(r, this.delay / 10)); } }
    async write(title, data, cb) {
        await this.step(data.length, cb); this.flaky();
        const f = `t${this.toc.next++}.bin`; fs.writeFileSync(path.join(this.dir, f), data);
        this.toc.tracks.push({ title, f, blocks: data.length / BLOCK }); this.save(); this.flaky();
        return this.toc.tracks.length - 1;
    }
    async read(i, cb) { if (process.env.MDSTORE_FAKE_HANG) for (;;); const d = fs.readFileSync(path.join(this.dir, this.toc.tracks[i].f)); await this.step(d.length, cb); return d; }
    async rename(i, title) { this.flaky(); this.toc.tracks[i].title = title; this.save(); this.flaky(); }
    async erase(i) { this.flaky(); this.toc.tracks.splice(i, 1); this.save(); this.flaky(); }
    // A file named "unplugged" in the folder takes the player away.
    flaky(chance = 1) { if (fs.existsSync(path.join(this.dir, 'unplugged'))) throw new Error('No simulated player found'); if (chance && Math.random() < Number(process.env.MDSTORE_FAKE_FAIL || 0)) throw new Error('Simulated USB failure'); }
    async format() { this.toc.tracks = []; this.save(); }
}

module.exports = { blocksIn, open: () => (process.env.MDSTORE_FAKE ? FakeDevice : NetMDDevice).open() };
