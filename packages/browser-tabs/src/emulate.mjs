import { devices } from 'playwright-core';

const NETWORKS = {
  '3g': { latency: 2000, down: 50_000, up: 50_000 },
  'slow 4g': { latency: 562.5, down: 180_000, up: 84_375 },
  'fast 4g': { latency: 165, down: 1_012_500, up: 168_750 },
  offline: { latency: 0, down: 0, up: 0, offline: true },
};
const plain = name => name.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

export function deviceNamed(name) {
  const wanted = plain(name);
  const names = Object.keys(devices);
  const found = names.find(one => plain(one) === wanted);
  if (found) return { name: found, ...devices[found] };
  const words = wanted.split(' ');
  const close = names.filter(one => !one.includes('landscape') && words.some(word => word.length > 2 && plain(one).includes(word)));
  throw new Error(`there is no device called ${JSON.stringify(name)}. ${close.length ? `Close to it: ${close.slice(-12).join(', ')}` : 'Try iPhone 15, Pixel 8, Galaxy S24 or iPad Mini. Add "landscape" to turn it'}`);
}

export function networkNamed(name) {
  const found = NETWORKS[plain(name)];
  if (!found) throw new Error(`network must be ${Object.keys(NETWORKS).join(', ')} or none`);
  return found;
}

function hints({ userAgent, name, isMobile }) {
  const version = /Chrome\/(\d+)/.exec(userAgent)?.[1];
  const android = /Android (\d+)?/.exec(userAgent);
  const brands = version ? [{ brand: 'Chromium', version }, { brand: 'Google Chrome', version }] : [];
  return { brands, platform: android ? 'Android' : /iPhone|iPad/.test(userAgent) ? 'iOS' : '', platformVersion: android?.[1] ?? '', architecture: '', model: android ? name : '', mobile: isMobile };
}

export async function sizeAs(session, device, { width, height } = device.viewport) {
  const turned = width > height;
  await session.send('Emulation.setDeviceMetricsOverride', {
    width, height, deviceScaleFactor: device.deviceScaleFactor, mobile: device.isMobile,
    screenOrientation: turned ? { type: 'landscapePrimary', angle: 90 } : { type: 'portraitPrimary', angle: 0 },
    ...(device.screen ? { screenWidth: device.screen.width, screenHeight: device.screen.height } : {}),
  });
}

export async function actAs(session, device) {
  const platform = /iPhone|iPad/.exec(device.userAgent)?.[0] ?? (device.userAgent.includes('Android') ? 'Linux armv8l' : undefined);
  await session.send('Emulation.setUserAgentOverride', { userAgent: device.userAgent, ...(platform ? { platform } : {}), userAgentMetadata: hints(device) });
  await session.send('Emulation.setTouchEmulationEnabled', { enabled: device.hasTouch, maxTouchPoints: 5 });
  await sizeAs(session, device);
}

export async function actAsItself(session) {
  await Promise.all([
    session.send('Emulation.setUserAgentOverride', { userAgent: '' }),
    session.send('Emulation.setTouchEmulationEnabled', { enabled: false }),
    session.send('Emulation.clearDeviceMetricsOverride'),
  ]);
}

// Chrome turns a tap into a click after the tap is answered, up to 300 ms later on a page with no viewport tag.
const CLICKED = `new Promise(done => { addEventListener('click', () => done(), { capture: true, once: true }); setTimeout(done, 450); })`;

export async function tap(session, { x, y }) {
  const clicked = session.send('Runtime.evaluate', { expression: CLICKED, awaitPromise: true }).catch(() => {});
  await session.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
  await session.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await clicked;
}

export async function slowNetwork(session, network) {
  const { latency, down, up, offline = false } = network ?? { latency: 0, down: -1, up: -1 };
  await session.send('Network.enable');
  await session.send('Network.emulateNetworkConditions', { offline, latency, downloadThroughput: down, uploadThroughput: up });
}

export const slowCpu = async (session, rate) => session.send('Emulation.setCPUThrottlingRate', { rate });
