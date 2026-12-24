import { describe, it, expect } from "vitest";

describe("readResult offset validation", () => {
  it("rejects negative offset", async () => {
    const { storeText, readResult } = await import("../src/browser/artifacts.js");
    const bigText = "x".repeat(50_000);
    const stored = await storeText(bigText);
    await expect(readResult(stored.handle!, -1)).rejects.toThrow("non-negative integer");
  });

  it("rejects fractional offset", async () => {
    const { storeText, readResult } = await import("../src/browser/artifacts.js");
    const bigText = "x".repeat(50_000);
    const stored = await storeText(bigText);
    await expect(readResult(stored.handle!, 1.5)).rejects.toThrow("non-negative integer");
  });
});
