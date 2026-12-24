import { describe, expect, it } from "vitest";
import { parseKey } from "../src/browser/keys.js";

describe("keys", () => {
  it("treats a trailing plus as the plus key", () => {
    expect(parseKey("+")).toMatchObject({ def: { key: "+", code: "", keyCode: 0, text: "+" }, modifiers: 0 });
    expect(parseKey("Ctrl++")).toMatchObject({ def: { key: "+" }, modifiers: 2 });
  });

  it("gives non-ASCII characters no physical key code", () => {
    expect(parseKey("ß")).toMatchObject({ def: { key: "ß", code: "", keyCode: 0, text: "ß" } });
    expect(parseKey("é").def.code).toBe("");
  });

  it("rejects unknown keys and modifiers", () => {
    expect(() => parseKey("Hyper+a")).toThrow('Unknown modifier "Hyper"');
    expect(() => parseKey("Launch")).toThrow('Unknown key "Launch"');
  });
});
