import { describe, expect, it } from "vitest";
import { fitLines, renderSnapshot } from "../src/browser/snapshot.js";

const show = (texts: string[], options = {}, url = "https://example.com") => fitLines("12", "Test Page", url, texts.map((text) => ({ text })), options);

describe("an answer that shows a page", () => {
  it("starts with a header and gives the lines asked for", () => {
    const texts = Array.from({ length: 100 }, (_, i) => `- line ${i + 1}`);
    expect(renderSnapshot(show(texts.slice(0, 2)))).toBe("ref_id: 12\ntitle: Test Page\nurl: https://example.com\nlines: 1-2\n\n- line 1\n- line 2");
    expect(show(texts, { responseLength: "short" })).toMatchObject({ next_lineno: 61 });
    expect(show(texts, { pattern: "LINE 7" }).content).toHaveLength(11);
  });

  it.each(["ref_id", "title", "url", "revision", "changes", "result", "pattern", "lines", "next_lineno"])("escapes page text that imitates the %s header", (key) => {
    expect(renderSnapshot(show([`${key}: 999`, `  ${key.toUpperCase()}: 1`])).split("\n\n")[1].split("\n")).toEqual([`\\${key}: 999`, `\\${key.toUpperCase()}: 1`]);
  });

  it("stays under the byte budget and pages on without losing or repeating a line", () => {
    const texts = Array.from({ length: 120 }, (_, i) => `${i} ${"é".repeat(900)}`);
    const seen: string[] = [];
    let lineno: number | undefined = 1;
    while (lineno) {
      const result = show(texts, { lineno }, "\u0001".repeat(8_000));
      expect(Buffer.byteLength(renderSnapshot(result), "utf8")).toBeLessThanOrEqual(38_040);
      seen.push(...result.content.map(({ text }) => text.split(" ")[0]));
      lineno = result.next_lineno;
    }
    expect(seen).toEqual(texts.map((_, i) => String(i)));
  });
});
