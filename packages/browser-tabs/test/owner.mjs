import fs from 'node:fs';
import { Chrome, Output, Tabs } from '../src/index.mjs';

const [dir, end] = process.argv.slice(2);
const chrome = new Chrome({ dir, executablePath: process.env.BROWSER_TABS_CHROME });
const tabs = new Tabs({ browser: chrome, output: new Output(`${dir}/out`) });
if (end === 'launching') console.log('launching');
const { tab } = await tabs.open({ owner: 'a', url: 'data:text/html,<title>Open</title>' });
await tabs.open({ owner: 'b' });
await tabs.screenshot({ owner: 'a', tab });
const session = await chrome.browser.newBrowserCDPSession();
const { commandLine } = await session.send('SystemInfo.getInfo');
const { processInfo } = await session.send('SystemInfo.getProcessInfo');
const profile = commandLine.match(/--user-data-dir=(\S+)/)[1];
console.log(JSON.stringify({ pids: processInfo.map(({ id }) => id), profile, socket: fs.readlinkSync(`${profile}/SingletonSocket`) }));
if (end === 'SIGKILL') process.kill(process.pid, 'SIGKILL');
if (end === 'abort') process.abort();
if (end === 'exit') process.exit(0);
if (end === 'close') await chrome.close();
if (end === 'both') {
  process.kill(processInfo.find(({ type }) => type === 'browser').id, 'SIGKILL');
  process.kill(process.pid, 'SIGKILL');
}
