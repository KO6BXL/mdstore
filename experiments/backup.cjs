// Read-only: saves TOC sectors and every track to ./backup
const fs = require('fs');
const { open, netmd } = require('./common.cjs');
const { ExploitStateManager, AtracRecovery, getBestSuited } = require('netmd-exploits');
(async () => {
    const dev = await open();
    const disc = await netmd.listContent(dev);
    const dir = 'backup/' + (disc.title || 'untitled').replace(/[^\w-]+/g, '_');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(dir + '/contents.json', JSON.stringify(disc, null, 1));
    const f = await dev.factory();
    for (let s = 0; s < 6; s++) fs.writeFileSync(`${dir}/toc${s}.bin`, await netmd.readUTOCSector(f, s));
    console.log('TOC saved');
    const sm = await ExploitStateManager.create(dev, f);
    const cls = getBestSuited(AtracRecovery, sm.device);
    console.log('using', cls._name);
    const ex = await sm.require(cls);
    const log = console.log; 
    for (let t = 0; t < disc.trackCount; t++) {
        const t0 = Date.now(); let last = 0, total = 0;
        const { data: d, extension } = await ex.downloadTrack(t, p => { total = p.total; if (p.action === 'READ' && Date.now() - last > 10000) { last = Date.now(); log(`track ${t + 1}: ${p.read}/${p.total}`); } });
        fs.writeFileSync(`${dir}/track${t + 1}.${extension || 'wav'}`, d);
        const frames = total * 11, expect = frames * 192;
        if (d.length < expect * 0.99) log(`WARNING track ${t + 1} looks short: expected about ${expect}`);
        log(`track ${t + 1} done: ${d.length} bytes in ${(Date.now() - t0) / 1000}s`);
    }
    await sm.unload(cls);
    process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
