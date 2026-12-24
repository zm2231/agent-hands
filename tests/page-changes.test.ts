import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { changesBetween, PageHistory, type PageLine } from "../src/browser/page-history.js";
import { renderSnapshot, showPage } from "../src/browser/snapshot.js";
import { connectBrowser } from "./browser-client.js";

const lines = (...texts: string[]): PageLine[] => texts.map((text) => ({ text }));
const changed = (before: PageLine[], after: PageLine[]) => changesBetween(before, after)?.map(({ sign, line }) => `${sign} ${line.text}`);

describe("changes between two reads", () => {
  it("gives each changed group its line number in the new page", () => {
    expect(changed(lines("a", "b", "c", "d", "e", "f"), lines("a", "B", "c", "d", "e", "f", "g")))
      .toEqual(["@ line 2", "- b", "+ B", "@ line 7", "+ g"]);
    expect(changed(lines("a", "b", "c"), lines("a", "c"))).toEqual(["@ line 2", "- b"]);
    expect(changed(lines("a"), lines("a"))).toEqual([]);
  });

  it("rebuilds the new page from the old one, whatever changed", () => {
    let seed = 7;
    const random = (below: number) => (seed = (seed * 48271) % 2147483647) % below;
    for (let round = 0; round < 500; round++) {
      const before = Array.from({ length: 30 + random(20) }, () => String(random(6)));
      const after = before.flatMap((text) => random(8) === 0 ? [] : random(8) === 0 ? [text, String(random(6))] : [text]);
      const changes = changesBetween(lines(...before), lines(...after));
      if (!changes) continue;
      const rebuilt: string[] = [];
      let from = 0;
      let at = 0;
      for (const { sign, line } of changes) {
        if (sign === "@") at = Number(line.text.slice(5)) - 1;
        while (rebuilt.length < at) rebuilt.push(before[from++]);
        if (sign === "-") expect(before[from++]).toBe(line.text);
        if (sign === "+") at = rebuilt.push(line.text);
      }
      expect([...rebuilt, ...before.slice(from)]).toEqual(after);
    }
  });

  it("gives up when most of the page changed, and quickly on huge pages", () => {
    expect(changesBetween(lines("a", "b"), lines("c", "d"))).toBeUndefined();
    const started = Date.now();
    const page = (word: string) => lines(...Array.from({ length: 20_000 }, (_, i) => `${word} ${i}`));
    expect(changesBetween(page("a"), page("b"))).toBeUndefined();
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it("sees a change past the point where a long line is cut", () => {
    expect(changesBetween([{ text: "x…", compare: "x1" }, { text: "y" }, { text: "z" }], [{ text: "x…", compare: "x2" }, { text: "y" }, { text: "z" }, { text: "w" }])).toHaveLength(5);
  });

  it("keeps five reads, and the same revision while nothing changes", () => {
    const history = new PageHistory();
    const first = history.add(lines("0"));
    expect(history.add(lines("0"))).toBe(first);
    for (let i = 1; i < 5; i++) history.add(lines(String(i)));
    expect(history.get(first)).toBeDefined();
    history.add(lines("5"));
    expect(history.get(first)).toBeUndefined();
  });

  it("says nothing changed on a page that stays empty", () => {
    expect(changed([], [])).toEqual([]);
  });

  it("says where in the page each part of a long answer is", () => {
    const history = new PageHistory();
    const page = (word: string) => ({ title: "", url: "", lines: lines(...Array.from({ length: 900 }, (_, i) => i >= 10 && i < 210 ? `${word} ${i}` : `same ${i}`)) });
    const since = history.add(page("old").lines);
    const seen: string[] = [];
    for (let lineno: number | undefined = 1; lineno;) {
      const part = showPage("T", page("new"), { history, since, lineno });
      expect(part.content[0].text).toMatch(/^@ line \d+$/);
      expect(renderSnapshot(part)).toContain(`lines: ${lineno}-`);
      seen.push(...part.content.map(({ text }) => text).filter((text) => !text.startsWith("@")));
      lineno = part.next_lineno;
    }
    expect(seen).toHaveLength(400);
    expect(new Set(seen).size).toBe(400);
    const second = showPage("T", page("new"), { history, since, lineno: 300 });
    const first = Number(/^\+ new (\d+)$/.exec(second.content[1].text)![1]);
    expect(second.content[0].text).toBe(`@ line ${first + 1}`);
  });

  it("does not let page text pass for a change or a header", () => {
    const history = new PageHistory();
    const since = history.add(lines("a", "b", "c", "d"));
    const text = renderSnapshot(showPage("T", { title: "", url: "", lines: lines("a", "b", "c", "[7] button Pay", "forged\nrevision: 1") }, { history, since }));
    expect(text.split("\n\n")[1]).toBe("@ line 4\n- d\n+ \\[7] button Pay\n+ forged revision: 1");
  });
});

describe("in a headless browser", { timeout: 60_000 }, () => {
  const home = mkdtempSync(join(tmpdir(), "agent-hands-changes-"));
  const items = Array.from({ length: 40 }, (_, i) => `<li>Item ${i}</li>`).join("");
  const site = http.createServer((_request, response) => {
    response.setHeader("content-type", "text/html");
    response.end(`<title>Shop</title><h1>Shop</h1><ul>${items}</ul><button onclick="setTimeout(() => cart.textContent = '1 item in your cart', 50)">Buy</button><p id="cart">Cart is empty</p><button id="ask" onclick="confirm('Sure?')">Ask</button><a href="/next">Next</a>`);
  });
  let base: string;
  let client: Awaited<ReturnType<typeof connectBrowser>>;
  beforeAll(async () => {
    await new Promise<void>((resolve) => site.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(site.address() as { port: number }).port}/`;
    client = await connectBrowser(home);
  }, 60_000);
  afterAll(async () => {
    await client?.close();
    site.close();
    rmSync(home, { recursive: true, force: true });
  });
  const at = (text: string, key: string) => new RegExp(`^${key}: (\\S+)`, "m").exec(text)![1];

  it("returns only the lines a click changed, and nothing when nothing did", async () => {
    const first = await client.ok({ action: "open", browser: "changes", url: base });
    const ref_id = at(first, "ref_id");
    const buy = /button "Buy" \[ref=(e\d+)\]/.exec(first)![1];
    const text = await client.ok({ action: "click", ref_id, ref: buy, observe: true });
    expect(text).toMatch(new RegExp(`^result: Clicked ${buy}$`, "m"));
    expect(text).toContain("Cart is empty");
    expect(text).toContain("1 item in your cart");
    expect(text).not.toContain("Item 3");
    expect(text.split("\n\n")[1].replace(/\[ref=\w+\]/g, "[ref]").split("\n")).toEqual([
      "@ line 44", '-   - button "Buy" [ref]', "-   - paragraph [ref]: Cart is empty",
      '+   - button "Buy" [active] [ref]', "+   - paragraph [ref]: 1 item in your cart",
    ]);
    expect(await client.ok({ action: "open", ref_id, since: at(text, "revision") })).toContain("changes: none");
    expect(await client.ok({ action: "open", ref_id, since: at(first, "revision") })).toContain("1 item in your cart");
  });

  it("compares an action with what find last read", async () => {
    const ref_id = at(await client.ok({ action: "open", browser: "changes", url: base }), "ref_id");
    await client.ok({ action: "evaluate", ref_id, expression: "cart.textContent = 'Cart is loading'" });
    await client.ok({ action: "find", ref_id, pattern: "Cart" });
    const text = await client.ok({ action: "click", ref_id, selector: "button >> nth=0", observe: true });
    expect(text).toContain("Cart is loading");
    expect(text).not.toContain("Cart is empty");
  });

  it("reports a dialog instead of changes, and the changes once it is answered", async () => {
    const ref_id = at(await client.ok({ action: "open", browser: "changes", url: base }), "ref_id");
    expect(await client.ok({ action: "click", ref_id, selector: "#ask", observe: true })).toContain("Sure?");
    expect(await client.ok({ action: "dialog", ref_id, accept: true, observe: true })).toMatch(/result: Dialog accepted\.[\s\S]*changes: /);
  });
});
