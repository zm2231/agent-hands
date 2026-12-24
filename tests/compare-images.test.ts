import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PNG } from "pngjs";
import { afterAll, describe, expect, it } from "vitest";
import { compareImages, type Area } from "../src/browser/compare-images.js";

const dir = mkdtempSync(join(tmpdir(), "ah-compare-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function image(width: number, height: number, ...boxes: Area[]): Buffer {
  const png = new PNG({ width, height });
  png.data.fill(255);
  for (const box of boxes) for (let y = box.y; y < box.y + box.height; y++) for (let x = box.x; x < box.x + box.width; x++) png.data.set([0, 0, 200, 255], (y * width + x) * 4);
  return PNG.sync.write(png);
}
const saved = (name: string, data: Buffer | string) => {
  writeFileSync(join(dir, name), data);
  return join(dir, name);
};

describe("comparing screenshots", () => {
  const a = { x: 20, y: 30, width: 40, height: 10 };
  const b = { x: 300, y: 200, width: 50, height: 50 };

  it("says nothing changed for the same picture", async () => {
    expect(await compareImages(saved("same.png", image(400, 300, a)), image(400, 300, a))).toEqual({ changed_percent: 0, areas: [] });
  });

  it("finds each changed area, largest first, and marks it", async () => {
    const { marked, ...found } = await compareImages(saved("blank.png", image(400, 300)), image(400, 300, a, b));
    expect(found).toEqual({ changed_percent: 2.42, areas: [b, a] });
    const png = PNG.sync.read(marked!);
    expect([...png.data.subarray((197 * 400 + 320) * 4, (197 * 400 + 320) * 4 + 3)]).toEqual([230, 0, 0]);
  });

  it("counts what was added when the page grew", async () => {
    const found = await compareImages(saved("short.png", image(100, 100)), image(100, 200));
    expect(found).toMatchObject({ changed_percent: 50, before_size: "100x100", after_size: "100x200", areas: [{ x: 0, y: 100, width: 100, height: 100 }] });
  });

  it("does not round a single changed pixel down to nothing", async () => {
    expect((await compareImages(saved("big.png", image(1000, 1000)), image(1000, 1000, { x: 999, y: 999, width: 1, height: 1 }))).changed_percent).toBe(0.01);
  });

  it("explains a missing file and one that is not a PNG", async () => {
    await expect(compareImages(join(dir, "none.png"), image(1, 1))).rejects.toThrow("There is no screenshot to compare with");
    await expect(compareImages(saved("text.png", "hello"), image(1, 1))).rejects.toThrow("is not a PNG image");
  });
});
