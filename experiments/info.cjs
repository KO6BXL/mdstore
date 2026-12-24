const { open, netmd } = require('./common.cjs');
(async () => {
    const dev = await open();
    console.log('device:', dev.netMd.getDeviceName());
    console.log('status:', await netmd.getDeviceStatus(dev));
    console.log('disc:', JSON.stringify(await netmd.listContent(dev), null, 1));
    if (process.argv.includes('--fw')) {
        const f = await dev.factory();
        const code = await f.getDeviceCode();
        console.log('firmware:', code, await netmd.getDescriptiveDeviceCode(code));
    }
    process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
