import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';

const ANSWER_MS = 2_000;
const POLL_MS = 20;

const size = bytes => bytes >= 1 << 20 ? `${Math.floor(bytes / (1 << 20))} MB` : `${bytes} bytes`;

function names(folder) {
  try {
    return fs.readdirSync(folder);
  } catch {
    return [];
  }
}

function onDisk(target) {
  const stat = fs.lstatSync(target, { throwIfNoEntry: false });
  if (!stat?.isDirectory()) return stat?.size ?? 0;
  return names(target).reduce((sum, name) => sum + onDisk(path.join(target, name)), 0);
}

// Chrome saves this owner's files straight into its folder, so what the folder holds is what the owner uses,
// unfinished files included. Chrome tells every owner about every download, but only its own can be cancelled
// here or have a file here.
export class DownloadLimits {
  constructor({ fileBytes = Infinity, ownerBytes = Infinity }, folder) {
    this.fileBytes = fileBytes;
    this.ownerBytes = ownerBytes;
    this.folder = folder;
    this.running = new Map();
    this.refused = new Map();
  }

  async watch(browser, browserContextId) {
    this.browserContextId = browserContextId;
    this.session = await browser.newBrowserCDPSession();
    if (this.closed) return this.close();
    this.session.on('Browser.downloadWillBegin', ({ guid, url, suggestedFilename }) => this.running.set(guid, { url, name: suggestedFilename }));
    this.session.on('Browser.downloadProgress', ({ guid, state, receivedBytes, totalBytes }) => {
      if (state === 'inProgress') return this.check(guid, Math.max(receivedBytes, totalBytes));
      if (state === 'completed') this.finish(guid);
      this.running.delete(guid);
      // A refusal nobody asked about must not explain a later failure of the same address.
      setTimeout(() => this.refused.delete(guid), 2 * ANSWER_MS).unref();
    });
    await this.apply();
  }

  async apply() {
    fs.mkdirSync(this.folder, { recursive: true, mode: 0o700 });
    await this.session.send('Browser.setDownloadBehavior', { behavior: 'allowAndName', browserContextId: this.browserContextId, downloadPath: this.folder, eventsEnabled: true });
  }

  close() {
    this.closed = true;
    this.session?.detach().catch(() => {});
  }

  over(guid, bytes) {
    if (bytes > this.fileBytes) return 'file';
    const others = names(this.folder).filter(name => !name.startsWith(guid)).reduce((sum, name) => sum + onDisk(path.join(this.folder, name)), 0);
    return others + bytes > this.ownerBytes ? 'owner' : null;
  }

  check(guid, bytes) {
    if (this.refused.has(guid)) return;
    const limit = this.over(guid, bytes);
    if (!limit) return;
    const refusal = { ...this.running.get(guid), limit, sure: false };
    this.refused.set(guid, refusal);
    this.session.send('Browser.cancelDownload', { guid, browserContextId: this.browserContextId }).then(() => { refusal.sure = true; }, () => {
      if (this.refused.get(guid) === refusal) this.refused.delete(guid);
    });
  }

  // A small file can be complete before Chrome reports its size.
  finish(guid) {
    const file = path.join(this.folder, guid);
    const stat = fs.statSync(file, { throwIfNoEntry: false });
    const limit = stat && this.over(guid, stat.size);
    if (!limit) return;
    fs.rmSync(file, { force: true });
    this.refused.set(guid, { ...this.running.get(guid), limit, sure: true });
  }

  // Playwright names a download only once it is complete. One that failed is known by its address and name.
  async refusal(download) {
    const deadline = Date.now() + ANSWER_MS;
    let alike = [];
    while (Date.now() < deadline) {
      alike = [...this.refused].filter(([, { url, name }]) => url === download.url() && name === download.suggestedFilename());
      const sure = alike.find(([, refusal]) => refusal.sure);
      if (sure || alike.length === 0) return sure;
      await pause(POLL_MS);
    }
    for (const [guid] of alike) this.refused.delete(guid);
  }

  async save(entry, download) {
    const failed = await download.failure().catch(error => error.message);
    let guid;
    let limit;
    if (failed) [guid, { limit } = {}] = await this.refusal(download) ?? [];
    else {
      guid = path.basename(await download.path().catch(() => ''));
      if (guid) this.finish(guid);
      // A file that completed within the limits is kept, even if a cancel was already on its way.
      if (!fs.existsSync(path.join(this.folder, guid))) limit = this.refused.get(guid)?.limit;
    }
    this.refused.delete(guid);
    if (limit) {
      const error = limit === 'file' ? `cancelled: files here may be at most ${size(this.fileBytes)} each`
        : `cancelled: your downloads may take at most ${size(this.ownerBytes)} in all; delete files you no longer need`;
      return void Object.assign(entry, { state: 'failed', limit, error });
    }
    if (failed) return void Object.assign(entry, { state: 'failed', error: failed });
    try {
      const file = path.join(this.folder, entry.id, entry.name);
      fs.mkdirSync(path.dirname(file), { mode: 0o700 });
      fs.renameSync(path.join(this.folder, guid), file);
      Object.assign(entry, { bytes: fs.statSync(file).size, file, state: 'done' });
    } catch (error) {
      Object.assign(entry, { state: 'failed', error: error.message });
    }
  }
}
