import { changesBetween } from "../src/browser/page-history.js";
import { describe, it, expect } from "vitest";
import { renderSnapshot, takeSnapshot, readPage } from "../src/browser/snapshot.js";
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
  const read = async (...nodes: Array<[string, string, string[]?, string?]>) => {
    const parent = new Map(nodes.flatMap(([, , childIds], i) => (childIds ?? []).map((id) => [id, String(i)])));
    const cdp = createFakeCDP([{ method: "Accessibility.getFullAXTree", result: { nodes: nodes.map(([role, name, childIds, value], i) => ({
      nodeId: String(i), parentId: parent.get(String(i)), childIds: childIds ?? [], role: { value: role }, name: { value: name }, value: { value }, backendDOMNodeId: i + 1,
    })) } }]);
    return (await readPage(cdp, "session-1", new ElementRefs())).lines;
  };

  it("keeps text its button or heading does not already show", async () => {
    const shown = async (...nodes: Parameters<typeof read>) => (await read(...nodes)).map(({ text }) => text);
    expect(await shown(["button", "Cart", ["1"]], ["StaticText", "art"])).toEqual(["[1] button Cart", "art"]);
    expect(await shown(["link", "Read more", ["1", "2"]], ["StaticText", "Read "], ["StaticText", "more"])).toEqual(["[1] link Read more"]);
    expect(await shown(["textbox", "Note", ["1"], "milk"], ["StaticText", "milk"])).toEqual(["[1] textbox Note = milk"]);
    const long = `${"x".repeat(2_500)}END`;
    expect((await shown(["heading", long, ["1"]], ["StaticText", long])).join("")).toContain("END");
  });

  it("compares names past the point where they are cut", async () => {
    const long = "x".repeat(2_500);
    for (const role of ["heading", "image", "button", "row"]) {
      const compared = async (end: string) => (await read([role, long + end])).map((line) => line.compare ?? line.text).join("\n");
      expect(await compared("a"), role).not.toBe(await compared("b"));
    }
  });

  it("does not let page text pass for a change marker", async () => {
    for (const text of ["+ approved", "- removed", "@ line 4"]) expect((await read(["StaticText", text]))[0].text).toBe(`\\${text}`);
    expect((await read(["StaticText", "+1 555 0100"]))[0].text).toBe("+1 555 0100");
    const rest: Array<[string, string]> = [["heading", "One"], ["heading", "Two"], ["heading", "Three"]];
    const marker = await read(["StaticText", "+ approved"], ...rest);
    const escaped = await read(["StaticText", "\\+ approved"], ...rest);
    for (const [before, after] of [[marker, escaped], [escaped, marker]]) {
      expect(changesBetween(before, after)?.map(({ sign }) => sign)).toEqual(["@", "-", "+"]);
    }
  });

  it("reads in page order, keeps a sentence together and says nothing twice", async () => {
    const node = (nodeId: string, parentId: string | undefined, role: string, name: string, childIds: string[] = []) =>
      ({ nodeId, parentId, childIds, role: { value: role }, name: { value: name }, backendDOMNodeId: Number(nodeId) });
    const cdp = createFakeCDP([{ method: "Accessibility.getFullAXTree", result: { nodes: [
      node("1", undefined, "RootWebArea", "", ["2", "3", "4", "5", "6"]),
      node("6", "1", "textbox", "Search", ["60"]),
      node("60", "6", "StaticText", "Search"),
      node("2", "1", "heading", "Shop", ["20"]),
      node("3", "1", "paragraph", "", ["30", "31", "32"]),
      node("4", "1", "row", "Lamp Buy", ["40", "41"]),
      node("5", "1", "generic", "", ["50", "51"]),
      node("20", "2", "StaticText", "Shop"),
      node("30", "3", "StaticText", "You have "),
      node("31", "3", "generic", "", ["310"]),
      node("32", "3", "StaticText", " in your cart"),
      node("40", "4", "cell", "Lamp", ["400"]),
      node("41", "4", "button", "Buy", ["410"]),
      node("50", "5", "generic", "", ["500"]),
      node("51", "5", "generic", "", ["510"]),
      node("310", "31", "StaticText", "2 items"),
      node("400", "40", "StaticText", "Lamp"),
      node("410", "41", "StaticText", "Buy"),
      node("500", "50", "StaticText", "Terms"),
      node("510", "51", "StaticText", "Privacy"),
    ] } }]);
    const text = renderSnapshot(await takeSnapshot(cdp, "session-1", "ABCDEF12", new ElementRefs(), {}));
    expect(text.split("\n\n")[1].split("\n")).toEqual(["## Shop", "You have 2 items in your cart", "Lamp", "[1] button Buy", "Terms", "Privacy", "[2] textbox Search"]);
  });

  it("keeps words apart when only a space node separates them, and adds no blank lines", async () => {
    const node = (nodeId: string, parentId: string | undefined, role: string, name: string, childIds: string[] = []) =>
      ({ nodeId, parentId, childIds, role: { value: role }, name: { value: name }, backendDOMNodeId: Number(nodeId) });
    const cdp = createFakeCDP([{ method: "Accessibility.getFullAXTree", result: { nodes: [
      node("1", undefined, "RootWebArea", "", ["2", "3", "4"]),
      node("2", "1", "paragraph", "", ["20", "21", "22", "23", "24"]),
      node("20", "2", "StaticText", "Hello"),
      node("21", "2", "StaticText", " "),
      node("22", "2", "StaticText", "\n  "),
      node("23", "2", "StaticText", "world"),
      node("24", "2", "StaticText", " "),
      node("3", "1", "paragraph", "", ["30"]),
      node("30", "3", "StaticText", " "),
      node("4", "1", "paragraph", "", ["40", "41"]),
      node("40", "4", "StaticText", " "),
      node("41", "4", "StaticText", "Bye"),
    ] } }]);
    const { lines } = await readPage(cdp, "session-1", new ElementRefs());
    expect(lines.map(({ text }) => text)).toEqual(["Hello world", "Bye"]);
  });

  it("breaks a long paragraph only at spaces, so no word is split, joined or lost", async () => {
    const node = (nodeId: string, parentId: string | undefined, role: string, name: string, childIds: string[] = []) =>
      ({ nodeId, parentId, childIds, role: { value: role }, name: { value: name }, backendDOMNodeId: Number(nodeId) });
    const paragraph = async (...parts: string[]) => {
      const cdp = createFakeCDP([{ method: "Accessibility.getFullAXTree", result: { nodes: [
        node("1", undefined, "paragraph", "", parts.map((_, i) => String(i + 2))),
        ...parts.map((part, i) => node(String(i + 2), "1", "StaticText", part)),
      ] } }]);
      return (await readPage(cdp, "session-1", new ElementRefs())).lines.map(({ text }) => text);
    };
    const words = Array.from({ length: 400 }, (_, i) => `word${i}`).join(" ");
    const lines = await paragraph(words.slice(0, 690), words.slice(690, 1501), words.slice(1501));
    expect(lines.every((line) => line.length <= 700)).toBe(true);
    expect(lines.join(" ")).toBe(words);
    expect(await paragraph(`${"a".repeat(699)} word`)).toEqual(["a".repeat(699), "word"]);
    expect(await paragraph(`${"a".repeat(700)} word`)).toEqual(["a".repeat(700), "word"]);
    expect(await paragraph("b".repeat(1500))).toEqual(["b".repeat(700), "b".repeat(700), "b".repeat(100)]);
    expect(await paragraph(`${"a".repeat(699)}😀b`)).toEqual(["a".repeat(699), "😀b"]);
    expect((await paragraph(`${"a ".repeat(345)}   ${"b".repeat(20)}`)).join(" ")).toBe(`${"a ".repeat(345)}   ${"b".repeat(20)}`);
  });

  it("reports a change in the space where a long paragraph is cut", async () => {
    const texts = [" word", "  word", "word"].map((end) => "a".repeat(699) + end);
    const read = (text: string) => readPage(pageOf([{ role: "StaticText", name: text }, ...Array.from({ length: 9 }, (_, i) => ({ role: "StaticText", name: `line ${i}` }))]), "session-1", new ElementRefs());
    const [one, two, none] = await Promise.all(texts.map(read));
    for (const [before, after] of [[one, two], [two, one], [one, none]]) expect(changesBetween(before.lines, after.lines)).not.toEqual([]);
  });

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

  it.each(["ref_id", "title", "url", "revision", "changes", "result", "pattern", "lines", "next_lineno"])("escapes page text that imitates the %s header", async (key) => {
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
