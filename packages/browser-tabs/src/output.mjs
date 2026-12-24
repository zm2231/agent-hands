import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const OWNER_BYTES = 64 << 20;
// A line over this fraction of an excerpt is cut to fit; a shorter one is left out whole.
const LONG_LINE = 8;

// A caller may re-encode results with an encoder that writes <, >, & and U+2028/U+2029 as six-byte escapes
// where JSON.stringify keeps one character, so each is counted as six.
export function encodedBytes(text) {
  return Buffer.byteLength(JSON.stringify(text)) + 5 * (text.match(/[<>&\u2028\u2029]/g)?.length ?? 0);
}

export function clipText(text, budget) {
  if (encodedBytes(text) <= budget) return text;
  let kept = '';
  let used = encodedBytes('…');
  for (const char of text) {
    const cost = encodedBytes(char) - 2;
    if (used + cost > budget) break;
    kept += char;
    used += cost;
  }
  return kept + '…';
}

export function excerpt(text, budget) {
  if (encodedBytes(text) <= budget) return { text, truncated: false };
  let kept = '';
  let used = 2;
  for (const line of text.split('\n')) {
    const cost = encodedBytes(line + '\n') - 2;
    if (used + cost > budget) {
      if (cost > budget / LONG_LINE && budget - used > 8) kept += clipText(line, budget - used + 2);
      break;
    }
    kept += line + '\n';
    used += cost;
  }
  return { text: kept, truncated: true };
}

export class Output {
  constructor(root, ownerBytes = OWNER_BYTES) {
    this.root = root;
    this.ownerBytes = ownerBytes;
  }

  clear() {
    fs.rmSync(this.root, { recursive: true, force: true });
  }

  dir(owner) {
    return path.join(this.root, createHash('sha256').update(owner).digest('hex').slice(0, 32));
  }

  downloads(owner) {
    return `${this.dir(owner)}-downloads`;
  }

  write(owner, stem, extension, data) {
    const size = Buffer.byteLength(data);
    if (size > this.ownerBytes) {
      throw Object.assign(new Error(`the result is ${size} bytes, over the ${this.ownerBytes} a session may keep`), { code: 'too_large' });
    }
    const dir = this.dir(owner);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = path.join(dir, `${stem}-${Date.now()}-${randomBytes(3).toString('hex')}.${extension}`);
    fs.writeFileSync(file, data, { mode: 0o600 });
    this.evict(dir, file);
    return file;
  }

  evict(dir, keep) {
    const files = fs.readdirSync(dir).flatMap(name => {
      const file = path.join(dir, name);
      const stat = fs.statSync(file, { throwIfNoEntry: false });
      return stat ? [{ file, size: stat.size, mtime: stat.mtimeMs }] : [];
    }).sort((a, b) => a.mtime - b.mtime);
    let total = files.reduce((sum, entry) => sum + entry.size, 0);
    for (const entry of files) {
      if (total <= this.ownerBytes) break;
      if (entry.file === keep) continue;
      fs.rmSync(entry.file, { force: true });
      total -= entry.size;
    }
  }

  removeOwner(owner) {
    fs.rmSync(this.dir(owner), { recursive: true, force: true });
    fs.rmSync(this.downloads(owner), { recursive: true, force: true });
  }
}
