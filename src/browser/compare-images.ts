import { readFile } from "node:fs/promises";
import { PNG } from "pngjs";

const TILE = 16;
const MOST_AREAS = 20;
const OUTLINE = [230, 0, 0, 255];
const ROUNDING = 2;
const MOST_PIXELS = 20_000_000;
const PNG_START = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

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

export async function earlierScreenshot(path: string): Promise<Buffer> {
  const data = await readFile(path).catch(() => { throw new Error(`There is no screenshot to compare with at ${path}.`); });
  if (!data.subarray(0, 8).equals(PNG_START)) throw new Error(`${path} is not a PNG image. Compare with a .png screenshot.`);
  checkSize(data, path);
  return data;
}

const sizeOf = (image: Buffer) => [image.readUInt32BE(16), image.readUInt32BE(20)];

function checkSize(image: Buffer, name: string, [width, height] = sizeOf(image)): void {
  if (width * height > MOST_PIXELS) throw new Error(`${name} is ${width}x${height}, too large to compare. Compare one element or the part in view.`);
}

function alike(before: Buffer, a: number, after: Buffer, b: number): boolean {
  for (let channel = 0; channel < 4; channel++) if (Math.abs(before[a + channel] - after[b + channel]) > ROUNDING) return false;
  return true;
}

export function checkMost(most: unknown): void {
  if (most !== undefined && !(Number(most) >= 0 && Number(most) <= 100)) throw new Error("The most that may change is a percentage, 0 to 100.");
}

export function compareImages(beforeData: Buffer, afterData: Buffer): Comparison & { share: number; marked?: Buffer } {
  checkSize(afterData, "The new screenshot");
  const [old, now] = [sizeOf(beforeData), sizeOf(afterData)];
  checkSize(afterData, "The area of both pictures together", [Math.max(old[0], now[0]), Math.max(old[1], now[1])]);
  const [before, after] = [PNG.sync.read(beforeData), PNG.sync.read(afterData)];
  const [width, height] = [Math.max(before.width, after.width), Math.max(before.height, after.height)];
  const sizes = before.width === after.width && before.height === after.height ? {} : { before_size: `${before.width}x${before.height}`, after_size: `${after.width}x${after.height}` };
  const changed = new Uint8Array(width * height);
  let [count, shown] = [0, 0];
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const inBefore = x < before.width && y < before.height;
      const inAfter = x < after.width && y < after.height;
      if (!inBefore && !inAfter) continue;
      shown++;
      if (inBefore && inAfter) {
        const [a, b] = [(y * before.width + x) * 4, (y * after.width + x) * 4];
        if (alike(before.data, a, after.data, b)) continue;
      }
      changed[y * width + x] = 1;
      count++;
    }
  }
  if (count === 0) return { changed_percent: 0, share: 0, areas: [] };
  const all = changedAreas(changed, width, height);
  const areas = all.slice(0, MOST_AREAS);
  const canvas = onCanvas(after, width, height);
  for (const area of areas) outline(canvas, area);
  const share = count / shown * 100;
  return {
    changed_percent: Math.max(Math.round(share * 100) / 100, 0.01),
    share,
    areas,
    ...(all.length > areas.length ? { more_areas: all.length - areas.length } : {}),
    ...sizes,
    marked: PNG.sync.write(canvas),
  };
}

export async function comparedWith(before: Buffer, image: Buffer, most: number | undefined, save: (marked: Buffer) => Promise<string>): Promise<Comparison & { marked_file?: string }> {
  checkMost(most);
  const { marked, share, ...found } = compareImages(before, image);
  const file = marked && await save(marked);
  if (most !== undefined && share > most) {
    const { x, y, width, height } = found.areas[0];
    throw new Error(`${Number(share.toPrecision(12))}% of the picture changed, more than ${most}%. The largest of ${found.areas.length + (found.more_areas ?? 0)} changed areas is ${width}x${height} at ${x},${y}. Marked picture: ${file}`);
  }
  return { ...found, ...(file ? { marked_file: file } : {}) };
}
