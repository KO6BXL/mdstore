'use strict';
const fs = require('fs'), path = require('path');
const { BLOCK } = require('./codec.cjs');
const SECTOR_SECONDS = 704 / 11025;    // SP playing time of one sector
const toBlocks = t => Math.floor(t / 512 / SECTOR_SECONDS);
const blocksIn = seconds => Math.round(seconds / SECTOR_SECONDS / 2); // LP2 tracks play for twice as long

// All track titles share 255 cells of 7 characters, and every track takes at least one.
const NAME_CELLS = 255;
const cells = title => Math.max(1, Math.ceil(title.length / 7));
const sleep = ms => new Promise(r => setTimeout(r, ms));
// The player works, but says no. Trying again will not help.
const nameRefused = () => Object.assign(new Error('The player refused the file name. The disc probably has no room for more names'), { code: 'refused' });

class NetMDDevice {
    patience = 60000; // ms to wait for a busy player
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
            freeCells: Math.floor(this.netmd.getRemainingCharactersForTitles(c).halfWidth / 7),
            tracks: this.netmd.getTracks(c).sort((a, b) => a.index - b.index).map(t => ({ index: t.index, title: t.title || '', seconds: Math.round(t.duration / 512) })),
        };
    }
    /** Closes a write that was cut short. Until then the player stays in "Edit", clicking, and accepts nothing else. */
    async endSession() {
        const steps = (async () => { for (const f of ['sessionKeyForget', 'leaveSecureSession', 'release']) await this.iface[f]().catch(() => {}); })();
        let timer; await Promise.race([steps, new Promise(r => { timer = setTimeout(r, this.patience / 2); })]); clearTimeout(timer);
    }
    /** The library waits forever for a busy player, so make sure that it is ready first. */
    async ready() {
        const start = Date.now();
        for (let ended = false; ;) {
            const { state } = await this.netmd.getDeviceStatus(this.iface), waited = Date.now() - start;
            if (['ready', 'discBlank'].includes(state)) return;
            if (waited > this.patience) throw new Error('The player stays busy. Stop it if it is playing. If it keeps clicking, take the battery out for a few seconds');
            // Long enough for normal work, so probably left over from a write that was cut short.
            if (!ended && waited > this.patience / 10) { await this.endSession(); ended = true; }
            await sleep(Math.min(500, this.patience / 20));
        }
    }
    async setTitle(index, title) {
        try { await this.iface.setTrackTitle(index, title); } catch (e) {
            throw /^Rejected/.test(e.message) ? nameRefused() : e;
        }
    }
    async write(title, data, onProgress) {
        await this.ready();
        const { Worker } = require('worker_threads');
        const { makeGetAsyncPacketIteratorOnWorkerThread } = require('netmd-js/dist/node-encrypt-worker');
        const w = new Worker(path.join(path.dirname(require.resolve('netmd-js')), 'node-encrypt-worker.js'));
        const ab = new Uint8Array(data).buffer; // own copy: it is transferred to the worker
        const failed = new Promise((_, rej) => w.once('error', rej));
        try {
            const t = new this.netmd.MDTrack(title, this.netmd.Wireformat.lp2, ab, 0x400, '', makeGetAsyncPacketIteratorOnWorkerThread(w));
            // The library sets the title itself, with the data already sent. This only makes its error clear.
            const iface = Object.create(this.iface, { setTrackTitle: { value: (i, name) => this.setTitle(i, name) } });
            const [index] = await Promise.race([failed, this.netmd.download(iface, t, p => onProgress(p.writtenBytes, p.totalBytes))]);
            return index;
        } catch (e) {
            await this.endSession(); throw e;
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
    async rename(index, title) { await this.setTitle(index, title); }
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
    freeCells() { return NAME_CELLS - 1 - this.toc.tracks.reduce((a, t) => a + cells(t.title), 0); }
    save() { fs.writeFileSync(this.db, JSON.stringify(this.toc)); }
    async list() {
        const total = 75000, used = this.toc.tracks.reduce((a, t) => a + t.blocks, 0);
        return { device: 'Simulated player', title: '', writable: true, freeBlocks: total - used, totalBlocks: total, freeCells: this.freeCells(),
            tracks: this.toc.tracks.map((t, index) => ({ index, title: t.title, seconds: Math.round(t.blocks * SECTOR_SECONDS * 2) })) };
    }
    async step(total, cb) { for (let i = 0; i <= 10; i++) { cb(Math.round(total * i / 10), total); if (this.delay) await new Promise(r => setTimeout(r, this.delay / 10)); } }
    async write(title, data, cb) {
        await this.step(data.length, cb); this.flaky();
        if (cells(title) > this.freeCells()) throw nameRefused();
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

module.exports = { blocksIn, cells, NAME_CELLS, NetMDDevice, open: () => (process.env.MDSTORE_FAKE ? FakeDevice : NetMDDevice).open() };
