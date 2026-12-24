import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';

const MATCH_MS = 2_000;
const POLL_MS = 20;
const RECENT = 200;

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
    this.begun = [];
    this.cancelled = new Map();
  }

  async watch(browser, browserContextId) {
    this.browserContextId = browserContextId;
    this.session = await browser.newBrowserCDPSession();
    this.session.on('Browser.downloadWillBegin', event => {
      this.begun.push(event);
      if (this.begun.length > RECENT) this.cancelled.delete(this.begun.shift().guid);
    });
    this.session.on('Browser.downloadProgress', ({ guid, state, receivedBytes, totalBytes }) => {
      if (state !== 'inProgress' || this.cancelled.has(guid)) return;
      const limit = this.over(guid, Math.max(receivedBytes, totalBytes));
      if (!limit) return;
      const cancelling = this.session.send('Browser.cancelDownload', { guid, browserContextId: this.browserContextId }).then(() => limit, () => null);
      this.cancelled.set(guid, cancelling);
    });
    await this.apply();
  }

  async apply() {
    fs.mkdirSync(this.folder, { recursive: true, mode: 0o700 });
    await this.session.send('Browser.setDownloadBehavior', { behavior: 'allowAndName', browserContextId: this.browserContextId, downloadPath: this.folder, eventsEnabled: true });
  }

  over(guid, bytes) {
    if (bytes > this.fileBytes) return 'file';
    const others = names(this.folder).filter(name => !name.startsWith(guid)).reduce((sum, name) => sum + onDisk(path.join(this.folder, name)), 0);
    return others + bytes > this.ownerBytes ? 'owner' : null;
  }

  // Playwright does not give a download's id. Two alike in one folder are the same file.
  async find(download, ours) {
    const deadline = Date.now() + MATCH_MS;
    do {
      for (const event of this.begun) {
        if (event.url !== download.url() || event.suggestedFilename !== download.suggestedFilename()) continue;
        const found = await ours(event.guid);
        if (!found || !this.begun.includes(event)) continue;
        this.begun.splice(this.begun.indexOf(event), 1);
        return { guid: event.guid, found };
      }
      await pause(POLL_MS);
    } while (Date.now() < deadline);
    return null;
  }

  refuse(entry, limit) {
    const error = limit === 'file' ? `cancelled: files here may be at most ${size(this.fileBytes)} each`
      : `cancelled: your downloads may take at most ${size(this.ownerBytes)} in all; delete files you no longer need`;
    Object.assign(entry, { state: 'failed', limit, error });
  }

  async save(entry, download) {
    const failed = await download.failure().catch(error => error.message);
    if (failed) {
      const refused = this.cancelled.size > 0 && await this.find(download, guid => this.cancelled.get(guid));
      if (!refused) return void Object.assign(entry, { state: 'failed', error: failed });
      this.cancelled.delete(refused.guid);
      return this.refuse(entry, refused.found);
    }
    const saved = await this.find(download, guid => fs.existsSync(path.join(this.folder, guid)));
    if (!saved) return void Object.assign(entry, { state: 'failed', error: 'the file was gone before it could be kept' });
    const partial = path.join(this.folder, saved.guid);
    const file = path.join(this.folder, entry.id, entry.name);
    try {
      const { size: bytes } = fs.statSync(partial);
      // A small file can be complete before Chrome reports its size.
      const limit = this.over(saved.guid, bytes);
      if (limit) {
        fs.rmSync(partial, { force: true });
        return this.refuse(entry, limit);
      }
      fs.mkdirSync(path.dirname(file), { mode: 0o700 });
      fs.renameSync(partial, file);
      Object.assign(entry, { bytes, file, state: 'done' });
    } catch (error) {
      Object.assign(entry, { state: 'failed', error: error.message });
    }
  }
}
