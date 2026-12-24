import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

const KEPT = 100;
const NAME_CHARS = 120;

function fileName(suggested) {
  const name = path.basename(String(suggested ?? '').replaceAll('\\', '/')).replace(/[\u0000-\u001f\u007f:]/g, '_');
  if (!name || name === '.' || name === '..') return 'download';
  const { name: stem, ext } = path.parse(name);
  return stem.slice(0, NAME_CHARS) + ext.slice(0, 20);
}

export class Downloads {
  constructor(page, dir, limits) {
    this.entries = [];
    this.count = 0;
    const started = download => {
      const folder = dir();
      if (!folder) return;
      const entry = { id: `d${randomBytes(4).toString('hex')}`, name: fileName(download.suggestedFilename()), url: download.url(), state: 'running' };
      this.add(entry);
      entry.finished = this.keep(entry, download, folder, limits());
    };
    page.on('download', started);
    this.stop = () => page.off('download', started);
  }

  since(count) {
    return count === this.count ? [] : this.entries.slice(count - this.count);
  }

  report({ id, ...news }) {
    let entry = this.entries.find(known => known.id === id);
    if (!entry) {
      entry = { id };
      entry.finished = new Promise(resolve => { entry.finish = resolve; });
      this.add(entry);
    }
    if (entry.state === 'done' || entry.state === 'failed') return;
    Object.assign(entry, news);
    if (entry.state !== 'running') entry.finish();
  }

  add(entry) {
    this.entries.push(entry);
    this.count++;
    if (this.entries.length > KEPT) this.entries.shift();
  }

  async keep(entry, download, dir, limits) {
    if (limits === false) Object.assign(entry, { state: 'failed', limit: 'off', error: 'downloads are turned off here' });
    else if (limits) await limits.save(entry, download);
    else await this.save(entry, download, dir);
  }

  async save(entry, download, dir) {
    try {
      const folder = path.join(dir, entry.id);
      fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
      const file = path.join(folder, entry.name);
      // Unlike saveAs, a copy fails when closing the owner has removed the folder.
      await fs.promises.copyFile(await download.path(), file, fs.constants.COPYFILE_FICLONE);
      entry.bytes = (await fs.promises.stat(file)).size;
      entry.file = file;
      entry.state = 'done';
      await download.delete().catch(() => {});
    } catch (error) {
      entry.state = 'failed';
      entry.error = await download.failure().catch(() => null) ?? error.message;
    }
  }
}

export function facts({ finished, finish, ...entry }) {
  return entry;
}
