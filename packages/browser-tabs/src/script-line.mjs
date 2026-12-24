import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export function stopAt(line, text) {
  const lines = text.split('\n');
  if (lines[line - 1] !== undefined) lines[line - 1] = `await globalThis.__stopHere();${lines[line - 1]}`;
  return lines.join('\n');
}

// Playwright compiles tests itself, on the main thread or its loader thread, so the
// line is added where either one reads the file.
export function initialize({ file, line }) {
  const { readFileSync } = fs;
  const { readFile } = fs.promises;
  const isFile = given => (typeof given === 'string' || given instanceof URL) && path.resolve(String(given).startsWith('file:') ? fileURLToPath(given) : given) === file;
  const changed = (given, content) => {
    if (!isFile(given)) return content;
    return typeof content === 'string' ? stopAt(line, content) : Buffer.from(stopAt(line, content.toString()));
  };
  fs.readFileSync = (given, ...rest) => changed(given, readFileSync(given, ...rest));
  fs.promises.readFile = async (given, ...rest) => changed(given, await readFile(given, ...rest));
}
