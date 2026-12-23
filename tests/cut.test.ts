import { expect, it } from "vitest";
import { findJsonSafeCut } from "../src/browser/artifacts.js";
import { cut } from "../src/kernel/cut.js";

it("cuts text without halving an emoji", () => {
  expect(["a😀b", "a😀b", "a😀b", "ab"].map((text, i) => cut(text, [1, 2, 3, 9][i]))).toEqual(["a", "a", "a😀", "ab"]);
  const text = "😀".repeat(100);
  for (let budget = 20; budget < 40; budget++) expect(text.slice(0, findJsonSafeCut(text, budget)).isWellFormed()).toBe(true);
});
