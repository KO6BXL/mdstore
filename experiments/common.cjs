const { WebUSB } = require('usb');
const netmd = require('netmd-js');
async function open() {
    const usb = new WebUSB({ allowedDevices: netmd.DevicesIds, deviceTimeout: 1000000 });
    const dev = await netmd.openNewDevice(usb);
    if (!dev) throw new Error('No NetMD device found');
    return dev;
}
module.exports = { open, netmd };
