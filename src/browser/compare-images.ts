import { readFile } from "node:fs/promises";
import pixelmatch from "pixelmatch";
import { PNG } from "pngjs";

const TILE = 16;
const MOST_AREAS = 20;
const OUTLINE = [230, 0, 0, 255];

export interface Area { x: number; y: number; width: number; height: number }
export interface Comparison { changed_percent: number; areas: Area[]; more_areas?: number; before_size?: string; after_size?: string }

function onCanvas(image: PNG, width: number, height: number): PNG {
  if (image.width === width && image.height === height) return image;
  const canvas = new PNG({ width, height });
  PNG.bitblt(image, canvas, 0, 0, image.width, image.height, 0, 0);
  return canvas;
}

function changedAreas(changed: Uint8Array, width: number, height: number): Area[] {
  const columns = Math.ceil(width / TILE);
  const rows = Math.ceil(height / TILE);
  const tiles = new Map<number, [number, number, number, number]>();
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (!changed[y * width + x]) continue;
      const key = Math.floor(y / TILE) * columns + Math.floor(x / TILE);
      const box = tiles.get(key);
      if (!box) tiles.set(key, [x, y, x, y]);
      else {
        box[0] = Math.min(box[0], x);
        box[2] = Math.max(box[2], x);
        box[3] = y;
      }
    }
  }
  const areas: Area[] = [];
  for (const start of [...tiles.keys()]) {
    if (!tiles.has(start)) continue;
    let [left, top, right, bottom] = tiles.get(start)!;
    const waiting = [start];
    while (waiting.length > 0) {
      const key = waiting.pop()!;
      const box = tiles.get(key);
      if (!box) continue;
      tiles.delete(key);
      left = Math.min(left, box[0]);
      top = Math.min(top, box[1]);
      right = Math.max(right, box[2]);
      bottom = Math.max(bottom, box[3]);
      const [column, row] = [key % columns, Math.floor(key / columns)];
      for (let r = Math.max(row - 1, 0); r <= Math.min(row + 1, rows - 1); r++) {
        for (let c = Math.max(column - 1, 0); c <= Math.min(column + 1, columns - 1); c++) waiting.push(r * columns + c);
      }
    }
    areas.push({ x: left, y: top, width: right - left + 1, height: bottom - top + 1 });
  }
  return areas.sort((a, b) => b.width * b.height - a.width * a.height);
}

function outline(image: PNG, area: Area): void {
  const [left, top] = [Math.max(area.x - 3, 0), Math.max(area.y - 3, 0)];
  const [right, bottom] = [Math.min(area.x + area.width + 2, image.width - 1), Math.min(area.y + area.height + 2, image.height - 1)];
  const dot = (x: number, y: number) => image.data.set(OUTLINE, (y * image.width + x) * 4);
  for (const inset of [0, 1]) {
    for (let x = left; x <= right; x++) [top + inset, bottom - inset].forEach((y) => dot(x, Math.min(Math.max(y, top), bottom)));
    for (let y = top; y <= bottom; y++) [left + inset, right - inset].forEach((x) => dot(Math.min(Math.max(x, left), right), y));
  }
}

async function earlier(path: string): Promise<PNG> {
  const data = await readFile(path).catch(() => { throw new Error(`There is no screenshot to compare with at ${path}.`); });
  try {
    return PNG.sync.read(data);
  } catch {
    throw new Error(`${path} is not a PNG image. Compare with a .png screenshot.`);
  }
}

export async function compareImages(beforePath: string, afterData: Buffer): Promise<Comparison & { marked?: Buffer }> {
  const [before, after] = [await earlier(beforePath), PNG.sync.read(afterData)];
  const [width, height] = [Math.max(before.width, after.width), Math.max(before.height, after.height)];
  const sizes = before.width === after.width && before.height === after.height ? {} : { before_size: `${before.width}x${before.height}`, after_size: `${after.width}x${after.height}` };
  const [old, now] = [onCanvas(before, width, height), onCanvas(after, width, height)];
  const mask = new Uint8Array(width * height * 4);
  pixelmatch(old.data, now.data, mask, width, height, { threshold: 0.1, diffMask: true });
  const changed = new Uint8Array(width * height);
  let count = 0;
  for (let i = 0; i < changed.length; i++) {
    const [x, y] = [i % width, Math.floor(i / width)];
    const inBoth = x < before.width && x < after.width && y < before.height && y < after.height;
    if (!inBoth || mask[i * 4 + 3] !== 0) count += changed[i] = 1;
  }
  if (count === 0) return { changed_percent: 0, areas: [] };
  const all = changedAreas(changed, width, height);
  const areas = all.slice(0, MOST_AREAS);
  for (const area of areas) outline(now, area);
  return {
    changed_percent: Math.max(Math.round(count / changed.length * 1e4) / 100, 0.01),
    areas,
    ...(all.length > areas.length ? { more_areas: all.length - areas.length } : {}),
    ...sizes,
    marked: PNG.sync.write(now),
  };
}

export async function comparedWith(path: string, image: Buffer, most: number | undefined, save: (marked: Buffer) => Promise<string>): Promise<Comparison & { marked_file?: string }> {
  const { marked, ...found } = await compareImages(path, image);
  const file = marked && await save(marked);
  if (most !== undefined && found.changed_percent > most) {
    const { x, y, width, height } = found.areas[0];
    throw new Error(`${found.changed_percent}% of the picture changed, more than ${most}%. The largest of ${found.areas.length + (found.more_areas ?? 0)} changed areas is ${width}x${height} at ${x},${y}. Marked picture: ${file}`);
  }
  return { ...found, ...(file ? { marked_file: file } : {}) };
}
