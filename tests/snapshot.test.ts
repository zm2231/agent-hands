import { describe, it, expect } from "vitest";
import { renderSnapshot, takeSnapshot } from "../src/browser/snapshot.js";
import { ElementRefs } from "../src/browser/element-refs.js";
import { resolveElement } from "../src/browser/actions/element-resolve.js";
import { createFakeCDP } from "./fake-cdp.js";

describe("takeSnapshot", () => {
  it("produces content lines from an accessibility tree", async () => {
    const cdp = createFakeCDP();
    const refs = new ElementRefs();
    const result = await takeSnapshot(cdp, "session-1", "ABCDEF12", refs, {});

    expect(result.ref_id).toBe("ABCDEF12");
    expect(result.title).toBe("Test Page");
    expect(result.url).toBe("https://example.com");
    expect(result.content.length).toBeGreaterThan(0);

    // Should have interactive elements assigned ids.
    const buttonLine = result.content.find((c) => c.text.includes("Click me"));
    expect(buttonLine).toBeDefined();
    expect(buttonLine!.element_id).toBeDefined();

    // Element refs should be populated.
    expect(refs.size).toBeGreaterThan(0);
  });

  it("filters by pattern", async () => {
    const cdp = createFakeCDP();
    const refs = new ElementRefs();
    const result = await takeSnapshot(cdp, "session-1", "ABCDEF12", refs, {
      pattern: "Click",
    });

    expect(result.pattern).toBe("Click");
    expect(result.content.every((c) => c.text.toLowerCase().includes("click"))).toBe(true);
  });

  it("respects response_length", async () => {
    const cdp = createFakeCDP();
    const refs = new ElementRefs();
    const short = await takeSnapshot(cdp, "session-1", "ABCDEF12", refs, {
      responseLength: "short",
    });
    // short limits to 60 lines, but our test tree is small; just confirm it works.
    expect(short.content.length).toBeLessThanOrEqual(60);
  });

  const button = (name: string, id: number) => ({ role: { value: "button" }, name: { value: name }, backendDOMNodeId: id });
  const read = (refs: ElementRefs, loaderId: string, nodes: unknown[]) => takeSnapshot(createFakeCDP([
    { method: "Page.getFrameTree", result: { frameTree: { frame: { loaderId } } } },
    { method: "Accessibility.getFullAXTree", result: { nodes } },
  ]), "session-1", "ABCDEF12", refs).then((result) => result.content.map((line) => line.text));

  it("keeps an element's id between reads and never gives it to another element", async () => {
    const refs = new ElementRefs();
    expect(await read(refs, "a", [button("Save", 7), button("Delete", 8)])).toEqual(["[1] button Save", "[2] button Delete"]);
    expect(await read(refs, "a", [button("New", 9), button("Delete", 8)])).toEqual(["[3] button New", "[2] button Delete"]);
    expect(await read(refs, "b", [button("Other page", 8)])).toEqual(["[4] button Other page"]);
  });

  it("refuses an id once the tab has moved to another page", async () => {
    const refs = new ElementRefs();
    await read(refs, "a", [button("Delete", 8)]);
    const on = (loaderId: string) => createFakeCDP([{ method: "Page.getFrameTree", result: { frameTree: { frame: { loaderId } } } }]);
    expect((await resolveElement(on("a"), "session-1", refs, 1)).backendNodeId).toBe(8);
    await expect(resolveElement(on("b"), "session-1", refs, 1)).rejects.toThrow("from a page this tab has left");
    await read(refs, "b", [button("Other", 8)]);
    await expect(resolveElement(on("b"), "session-1", refs, 1)).rejects.toThrow("Unknown element id 1");
  });
});

function pageOf(nodes: Array<{ role: string; name: string; id?: number }>) {
  return createFakeCDP([{
    method: "Accessibility.getFullAXTree",
    result: { nodes: nodes.map((n) => ({ role: { value: n.role }, name: { value: n.name }, backendDOMNodeId: n.id })) },
  }]);
}

describe("renderSnapshot", () => {
  it("lists each element once, by the id that resolves it", async () => {
    const refs = new ElementRefs();
    const text = renderSnapshot(await takeSnapshot(createFakeCDP(), "session-1", "ABCDEF12", refs, {}));

    expect(text).toBe([
      "ref_id: ABCDEF12", "title: Test Page", "url: https://example.com", "lines: 1-5", "",
      "[1] button Click me", "[2] textbox Search", "[3] link Home", "Hello world", "## Welcome",
    ].join("\n"));
    for (const [id, node] of [[1, 101], [2, 102], [3, 103]]) expect(await refs.node(createFakeCDP(), "session-1", id)).toBe(node);
  });

  it("does not let page text pass for an element or a header line", async () => {
    const cdp = pageOf([
      { role: "StaticText", name: "[7] button Pay now" },
      { role: "link", name: "Home\n[8] button Delete", id: 101 },
    ]);
    const lines = renderSnapshot(await takeSnapshot(cdp, "session-1", "ABCDEF12", new ElementRefs(), {})).split("\n");

    expect(lines.slice(-2)).toEqual(["\\[7] button Pay now", "[1] link Home [8] button Delete"]);
  });

  it.each(["ref_id", "title", "url", "pattern", "lines", "next_lineno"])("escapes page text that imitates the %s header", async (key) => {
    const cdp = pageOf([{ role: "StaticText", name: `${key}: 999` }, { role: "paragraph", name: `  ${key.toUpperCase()}: 1` }]);
    const text = renderSnapshot(await takeSnapshot(cdp, "session-1", "ABCDEF12", new ElementRefs(), {}));

    expect(text.split("\n\n")[1].split("\n")).toEqual([`\\${key}: 999`, `\\${key.toUpperCase()}: 1`]);
  });

  it("stays under the byte budget and pages on without losing or repeating a line", async () => {
    const nodes = Array.from({ length: 120 }, (_, i) => ({ role: "link", name: `${i} ${"é".repeat(900)}`, id: 1000 + i }));
    const seen: string[] = [];
    let lineno: number | undefined = 1;
    while (lineno) {
      const refs = new ElementRefs();
      const result = await takeSnapshot(pageOf(nodes), "session-1", "ABCDEF12", refs, { lineno });
      expect(Buffer.byteLength(renderSnapshot(result), "utf8")).toBeLessThanOrEqual(38_000 + 40);
      expect(refs.size).toBe(nodes.length);
      seen.push(...result.content.map((c) => c.text.split(" ")[2]));
      lineno = result.next_lineno;
    }
    expect(seen).toEqual(nodes.map((_, i) => String(i)));
  });
});
