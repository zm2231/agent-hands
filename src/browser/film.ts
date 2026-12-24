import { PNG } from "pngjs";

const WIDEST = 1568;
const GAP = 8;
const LABEL = 18;
const DOT = 2;
const BACKGROUND = 32;
const DIGITS: Record<string, string> = {
  0: "75557", 1: "26227", 2: "71747", 3: "71717", 4: "55711", 5: "74717", 6: "74757", 7: "71122", 8: "75757", 9: "75717", ".": "00002",
};

export interface Frame { at: number; image: Buffer }
export interface Strip { image: Buffer; width: number; height: number; columns: number; times: number[]; still_after_ms?: number }

export function checkFilm({ ms, frames }: { ms?: unknown; frames?: unknown }): void {
  if (ms !== undefined && !(Number(ms) >= 100 && Number(ms) <= 10_000)) throw new Error("A film lasts 100 to 10000 ms.");
  if (frames !== undefined && !(Number.isInteger(Number(frames)) && Number(frames) >= 2 && Number(frames) <= 12)) throw new Error("A film has 2 to 12 frames.");
}

function write(strip: PNG, text: string, left: number, top: number): void {
  [...text].forEach((letter, index) => [...DIGITS[letter]].forEach((row, down) => {
    for (let across = 0; across < 3; across++) {
      if (!(Number(row) & (4 >> across))) continue;
      for (let y = 0; y < DOT; y++) {
        const start = ((top + down * DOT + y) * strip.width + left + (index * 4 + across) * DOT) * 4;
        strip.data.fill(255, start, start + DOT * 4);
      }
    }
  }));
}

export function filmStrip(frames: Frame[]): Strip {
  const pictures = frames.map(({ image }) => PNG.sync.read(image));
  const cell = { width: Math.max(...pictures.map(({ width }) => width)), height: Math.max(...pictures.map(({ height }) => height)) };
  const columns = Math.max(Math.min(pictures.length, Math.floor((WIDEST - GAP) / (cell.width + GAP))), 1);
  const strip = new PNG({ width: columns * (cell.width + GAP) + GAP, height: Math.ceil(pictures.length / columns) * (cell.height + LABEL + GAP) });
  for (let at = 0; at < strip.data.length; at += 4) strip.data.set([BACKGROUND, BACKGROUND, BACKGROUND, 255], at);
  pictures.forEach((picture, index) => {
    const left = GAP + (index % columns) * (cell.width + GAP);
    const top = Math.floor(index / columns) * (cell.height + LABEL + GAP);
    write(strip, `${(frames[index].at / 1000).toFixed(2)}`, left, top + 4);
    PNG.bitblt(picture, strip, 0, 0, picture.width, picture.height, left, top + LABEL);
  });
  let still = frames.length - 1;
  while (still > 0 && frames[still - 1].image.equals(frames[still].image)) still--;
  return {
    image: PNG.sync.write(strip), width: strip.width, height: strip.height, columns, times: frames.map(({ at }) => at),
    ...(still < frames.length - 1 ? { still_after_ms: frames[still].at } : {}),
  };
}
