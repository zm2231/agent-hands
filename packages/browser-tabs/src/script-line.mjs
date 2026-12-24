import fs from 'node:fs';
import path from 'node:path';
import module from 'node:module';
import { fileURLToPath } from 'node:url';

export function stopAt(line, text) {
  const lines = text.split('\n');
  if (lines[line - 1] !== undefined) lines[line - 1] = `await globalThis.__stopHere();${lines[line - 1]}`;
  return lines.join('\n');
}

function parses(text) {
  try {
    module.stripTypeScriptTypes(text);
    return true;
  } catch {
    return false;
  }
}

// Says why a script cannot stop at a line, before any of it runs. A class may stand
// where any statement may, but not as the only body of an if or a loop.
export function whyNot(line, text) {
  const lines = text.split('\n');
  if (line > lines.length) return `it has ${lines.length} lines`;
  if (!module.stripTypeScriptTypes || !parses(text)) return undefined;
  const having = added => parses(lines.with(line - 1, added + lines[line - 1]).join('\n'));
  if (having('@@#')) return 'that line is inside a comment or a text';
  if (!having('class __Stop {} await 0;')) return 'that line must begin a statement in async code, not go on with one';
  return undefined;
}

export function testAt(line, text) {
  const starts = text.split('\n').slice(0, line).map(one => /^\s*\w*(?:[tT]est|\bit)(?:\.(?:only|skip|fixme|fail|slow))?\s*\(/.test(one));
  return starts.lastIndexOf(true) + 1 || undefined;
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
