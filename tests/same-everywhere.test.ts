import { PNG } from "pngjs";
import { readFile, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { connectDebugPort } from "../src/browser/cdp/debug-port.js";
import { connectExtension } from "../src/browser/cdp/extension.js";
import { closeBrowsers, createBrowserSurface, ensureUserChrome } from "../src/browser/surface.js";
import { startExtensionChrome } from "./extension-chrome.js";

const FRAME = `<title>Pay</title><label>Card <input id="card" oninput="document.querySelector('#seen').textContent = this.value"></label><p id="seen"></p>`;
const page = (frame: string) => `<title>Shop</title><h1>Shop</h1>
<label>Name <input id="name"></label>
<button id="greet" onclick="out.textContent = 'hi ' + document.querySelector('#name').value">Greet</button>
<select aria-label="Size"><option>S</option><option>L</option></select>
<button id="ask" onclick="out.textContent = 'said ' + confirm('Sure?')">Ask</button>
<button id="pop" onclick="window.open('/pop')">Pop</button>
<button id="more" onclick="window.n = (window.n ?? 0) + 1; if (window.n === 3) this.remove()">More</button>
<input type="file" aria-label="File" onchange="out.textContent = this.files[0].name">
<div id="tip" onmouseover="out.textContent = 'over'">Tip</div>
<div id="from" draggable="true" ondragstart="event.dataTransfer.setData('text', 'x')">From</div>
<div id="to" ondragover="event.preventDefault()" ondrop="out.textContent = 'dropped'">To</div>
<a href="/pop">A link</a><a id="save" href="/report">Save</a><a id="save-tab" target="_blank" href="/report">Save in a tab</a><a id="broken" href="/cut">Broken</a><p id="out">empty</p>
<iframe src="${frame}" title="Payment"></iframe><div style="height:3000px"></div><p>Bottom</p>`;

describe.each(["headless", "extension", "debug port"])("the same actions in a %s browser", { timeout: 30_000 }, (kind) => {
  const surface = createBrowserSurface();
  const cleanups: Array<() => unknown> = [];
  let base: string;
  let ref: string;

  const call = async (args: Record<string, unknown>) => {
    const result = await surface.handle("browser", args, {} as never);
    const { text } = result.content[0] as { text: string };
    if (result.isError) throw new Error(text);
    return text;
  };
  const act = (action: string, fields: Record<string, unknown> = {}) => call({ action, ref_id: ref, ...fields });
  const json = async (action: string, fields?: Record<string, unknown>) => JSON.parse(await act(action, fields)) as Record<string, any>;
  const out = async () => (await json("text", { selector: "#out" })).text as string;
  const open = async (url: string) => {
    const text = await call({ action: "open", url, ...(kind === "headless" ? { browser: "qa" } : {}) });
    return { text, ref: /^ref_id: (\S+)/m.exec(text)![1] };
  };
  const element = async (name: string) => new RegExp(`${name}[^\\n]*\\[ref=(\\w+)\\]`).exec(await act("open"))![1];

  beforeAll(async () => {
    const pay: Server = createServer((_, response) => response.setHeader("content-type", "text/html").end(FRAME));
    const shop: Server = createServer((request, response) => {
      if (request.url === "/report") return void response.writeHead(200, { "content-disposition": 'attachment; filename="report.csv"' }).end("a,b");
      if (request.url === "/cut") {
        response.writeHead(200, { "content-disposition": 'attachment; filename="cut.txt"', "content-length": "9000" }).write("x".repeat(4096));
        return void setTimeout(() => response.destroy(), 200);
      }
      response.writeHead(request.url === "/missing" ? 404 : 200, { "content-type": "text/html" }).end(request.url === "/pop" ? "<title>Pop</title><h1>Popped</h1>" : page(`http://localhost:${(pay.address() as AddressInfo).port}/`));
    });
    for (const server of [pay, shop]) {
      await new Promise<void>((resolve) => server.listen(0, resolve));
      cleanups.push(() => { server.closeAllConnections(); server.close(); });
    }
    base = `http://127.0.0.1:${(shop.address() as AddressInfo).port}`;
    if (kind !== "headless") {
      const chrome = await startExtensionChrome("about:blank");
      cleanups.push(() => chrome.stop());
      for (const [key, value] of Object.entries(chrome.env)) vi.stubEnv(key, value);
      await ensureUserChrome((signal) => kind === "extension" ? connectExtension(20_000, signal) : connectDebugPort(chrome.debugUrl, signal));
    }
    ({ ref } = await open(`${base}/`));
  }, 40_000);
  afterAll(async () => {
    await closeBrowsers();
    for (const cleanup of cleanups.reverse()) await cleanup();
    vi.unstubAllEnvs();
  });

  it("types, clicks and reads by ref and by selector", async () => {
    await act("type", { ref: await element("Name"), text: "Ann" });
    expect(await json("click", { ref: await element('"Greet"') })).toMatchObject({ ref_id: ref, title: "Shop", url: `${base}/` });
    expect(await out()).toBe("hi Ann");
    await act("type", { selector: "#name", text: "Bo" });
    await act("press_key", { selector: "#name", key: "Backspace" });
    await act("click", { selector: "text=Greet" });
    expect(await out()).toBe("hi B");
  });

  it("shows only what an action changed, and what changed since a read", async () => {
    await act("evaluate", { expression: "out.textContent = 'before'" });
    const revision = /^revision: (\S+)$/m.exec(await act("open"))![1];
    const seen = await act("evaluate", { expression: "document.querySelector('#name').value = 'Cy'" }).then(() => act("click", { selector: "#greet", observe: true }));
    expect(seen).toContain("result: Clicked #greet");
    expect(seen).toMatch(/\n- .*before\n(.*\n)*\+ .*hi Cy/);
    expect(await act("open", { since: revision })).toMatch(/\+ .*hi Cy/);
    expect(await act("find", { pattern: "hi cy" })).toMatch(/lines: \d+-\d+\n\n.*hi Cy/);
  });

  it("selects, hovers, drags and uploads", async () => {
    await act("select", { ref: await element("Size"), values: ["L"] });
    expect(await json("evaluate", { expression: "document.querySelector('select').value" })).toMatchObject({ value: "L" });
    await act("hover", { selector: "#tip" });
    expect(await out()).toBe("over");
    await act("drag", { selector: "#from", target: /\[ref=(\w+)\][^\n]*: To$/m.exec(await act("open"))![1] });
    expect(await out()).toBe("dropped");
    const file = join(tmpdir(), `same-${process.pid}.txt`);
    await writeFile(file, "x");
    cleanups.push(() => import("node:fs/promises").then(({ rm }) => rm(file, { force: true })));
    await act("upload", { ref: await element("File"), files: [file] });
    expect(await out()).toBe(`same-${process.pid}.txt`);
  });

  it("types into a payment frame from another site", async () => {
    await vi.waitFor(async () => expect(await act("open")).toContain("Card"), 5000);
    await act("type", { ref: await element("Card"), text: "4242" });
    expect(await act("open")).toMatch(/4242/);
  });

  it("runs a script file in the tab", async () => {
    const file = join(tmpdir(), `same-${process.pid}.mjs`);
    await writeFile(file, `await page.getByLabel('Name').fill(process.argv[2] ?? 'none');\nawait page.getByRole('button', { name: 'Greet' }).click();\nconsole.log(await page.title());\n`);
    cleanups.push(() => import("node:fs/promises").then(({ rm }) => rm(file, { force: true })));
    const batch = async (args: Record<string, unknown>) => ((await surface.handle("browser_batch", { ref_id: ref, ...args }, {} as never)).content[0] as { text: string }).text;
    const text = await batch({ steps: [{ action: "script", file, args: ["Di"], as: "title" }, { action: "type", selector: "#name", text: "%{title}" }] });
    expect(text).toMatch(/state: done, 2 steps[^]*"output":"Shop"/);
    expect(await out()).toBe("hi Di");
    expect(await json("evaluate", { expression: "document.querySelector('#name').value" })).toMatchObject({ value: "Shop" });
    expect(await batch({ workflow: file, until: "2" })).toContain("before line 2");
    await expect(act("script", { file })).rejects.toThrow("browser_batch");
  });

  it("reports a dialog and answers it", async () => {
    expect(await json("click", { selector: "#ask" })).toMatchObject({ dialog: { type: "confirm", message: "Sure?" } });
    await expect(act("click", { selector: "#greet" })).rejects.toThrow("dialog");
    await act("dialog", { accept: true });
    expect(await out()).toBe("said true");
  });

  it("names a tab the page opened, works in it and closes it", async () => {
    const { opened } = await json("click", { selector: "#pop" });
    expect(await call({ action: "open", ref_id: opened[0].ref_id })).toContain("Popped");
    await call({ action: "close", ref_id: opened[0].ref_id });
    await expect(call({ action: "open", ref_id: opened[0].ref_id })).rejects.toThrow(/not open|no tab/);
  });

  it("scrolls, waits, lists links, and takes page-wide screenshots in CSS pixels", async () => {
    expect(await json("scroll", { to: "bottom" })).toMatchObject({ atEnd: true });
    await act("scroll", { to: "top" });
    await act("evaluate", { expression: "setTimeout(() => out.textContent = 'ready now', 200)" });
    await act("wait", { text: "ready now" });
    expect((await json("links")).links).toContain("/pop");
    await act("resize", { width: 700, height: 500 });
    expect(await json("screenshot")).toMatchObject({ width: 700, height: 500, dpr: 1 });
    expect((await json("screenshot", { full_page: true })).height).toBeGreaterThan(3000);
    await act("raw", { method: "Emulation.setDeviceMetricsOverride", params: { width: 390, height: 844, deviceScaleFactor: 2, mobile: false } });
    expect(await json("screenshot")).toMatchObject({ width: 390, height: 844 });
    const button = JSON.parse((await json("evaluate", { expression: "JSON.stringify(document.querySelector('#greet').getBoundingClientRect())" })).value);
    const part = await json("screenshot", { selector: "#greet" });
    expect(Math.abs(part.width - button.width) + Math.abs(part.height - button.height)).toBeLessThan(3);
    await act("raw", { method: "Emulation.clearDeviceMetricsOverride" });
    await act("evaluate", { expression: "{ const edge = document.createElement('div'); edge.id = 'edge'; edge.textContent = 'x'; edge.style = 'position:absolute;left:-30px;top:5px;width:80px;height:20px'; document.body.append(edge); }" });
    expect(await json("screenshot", { selector: "#edge" })).toMatchObject({ width: 50, height: 20 });
    await act("evaluate", { expression: "document.querySelector('#edge').remove()" });
  });

  it("acts as a phone, and as itself again", async () => {
    const facts = async () => JSON.parse((await json("evaluate", { expression: "JSON.stringify([innerWidth, devicePixelRatio, navigator.maxTouchPoints, navigator.userAgent.includes('iPhone')])" })).value);
    await act("resize", { width: 720, height: 500 });
    const before = await facts();
    expect((await json("emulate", { device: "iPhone 15", network: "fast 4g", cpu: 2 })).result).toBe("Now: iPhone 15, 393 by 659; network fast 4g; processor 2 times slower");
    expect((await facts()).slice(1)).toEqual([3, 5, true]);
    const [width] = await facts();
    expect((await json("screenshot")).width).toBe(width);
    expect((await facts())[0]).toBe(width);
    await act("evaluate", { expression: "addEventListener('touchstart', () => { window.touched = true; }, { once: true })" });
    await act("click", { selector: "#greet" });
    expect((await json("evaluate", { expression: "String(window.touched)" })).value).toBe("true");
    await act("emulate", { device: "none", network: "none", cpu: 1 });
    expect(await facts()).toEqual(before);
  });

  it("checks accessibility and speed", async () => {
    await act("evaluate", { expression: "document.body.insertAdjacentHTML('beforeend', '<img id=\"dumb\" src=\"data:image/gif;base64,R0lGODlhAQABAAAAACw=\">') ?? 0" });
    expect((await json("accessibility", { selector: "#dumb" })).problems).toMatchObject([{ selector: "#dumb", detail: "Element does not have an alt attribute" }]);
    await act("evaluate", { expression: "document.querySelector('#dumb').remove()" });
    const speed = await json("speed");
    expect(speed.requests).toBeGreaterThan(0);
    expect(speed.first_paint_ms ?? speed.not_measured).toBeTruthy();
  });

  it("films a click, and says when the page stands still", async () => {
    const place = (style: string) => `position: fixed; z-index: 9; width: 100px; height: 100px; ${style}`;
    await act("evaluate", { expression: `document.body.insertAdjacentHTML("beforeend", '<div id="film"><style>#mover { transition: transform 600ms linear } #mover.on { transform: translateX(200px) }</style><button id="corner" style="${place("left: 0; top: 0; background: rgb(0, 0, 255); border: 0")}" onclick="mover.classList.add(\\'on\\')"></button><div id="mover" style="${place("left: 0; top: 200px; background: rgb(255, 0, 0)")}"></div></div>') ?? 0` });
    const film = await json("film", { selector: "#corner", ms: 1500, frames: 6 });
    expect(film.times).toHaveLength(6);
    expect(film.still_after_ms).toBeGreaterThanOrEqual(500);
    expect(film.still_after_ms).toBeLessThanOrEqual(film.times.at(-1));
    const { width, data } = PNG.sync.read(await readFile(film.file));
    const cell = (width - 8) / film.columns;
    const color = (index: number, x: number, y: number) => {
      const at = ((Math.floor(index / film.columns) * (film.height / Math.ceil(6 / film.columns)) + 18 + y) * width + 8 + (index % film.columns) * cell + x) * 4;
      return [...data.subarray(at, at + 3)];
    };
    for (let index = 0; index < 6; index++) expect(color(index, 3, 3), `picture ${index}`).toEqual([0, 0, 255]);
    await expect(json("film", { ms: 60_000 })).rejects.toThrow("100 to 10000 ms");
    await act("evaluate", { expression: "document.querySelector('#film').remove()" });
  });

  it("finds what is wrong with the layout, and leaves the page where it was", async () => {
    await act("evaluate", { expression: "scrollTo(0, 0); document.body.insertAdjacentHTML('beforeend', '<div id=cut style=\"width: 40px; white-space: nowrap; overflow: hidden\">Far too long for this</div>')" });
    const { problems } = await json("layout");
    expect(problems).toContainEqual(expect.objectContaining({ problem: "text is cut off", selector: "#cut" }));
    expect((await json("evaluate", { expression: "scrollY" })).value).toBe("0");
    expect((await json("layout", { selector: "#cut" })).problems).toHaveLength(1);
    await act("evaluate", { expression: "cut.remove()" });
  });

  it("keeps console output and requests, and sends raw commands that last", async () => {
    await act("evaluate", { expression: "console.error('oops')" });
    expect((await json("console", { errors: true })).console).toContain("oops");
    const { network } = await json("network", { filter: "/" });
    expect(network).toMatch(/^r\d+  200  GET  document  \d+ms  \d+B  http/m);
    const id = /^(r\d+)  200  GET  document/m.exec(network)![1];
    expect(await json("network", { request: id })).toMatchObject({ request: expect.stringContaining("Response headers:"), network: expect.stringContaining("<") });
    await act("raw", { method: "Emulation.setEmulatedMedia", params: { media: "print" } });
    expect(await json("evaluate", { expression: "matchMedia('print').matches" })).toMatchObject({ value: "true" });
    await expect(act("raw", { method: "Browser.close" })).rejects.toThrow("raw takes a CDP method in one of");
  });

  it("says where a downloaded file is", async () => {
    for (const work of [() => json("click", { selector: "#save" }), () => json("click", { selector: "#save-tab" })]) {
      const { downloads } = await work();
      expect(downloads).toMatchObject([{ state: "done", bytes: 3, url: `${base}/report`, name: expect.stringMatching(/^report.*csv$/) }]);
      expect(await readFile(downloads[0].file, "utf8")).toBe("a,b");
    }
    expect(await call({ action: "navigate", ref_id: ref, url: `${base}/report` })).toMatch(/report[^"]*csv/);
    const { downloads: [broken] } = await json("click", { selector: "#broken" });
    expect(broken).toMatchObject({ name: "cut.txt" });
    expect((await json("downloads", { download: broken.id })).downloads).toMatchObject([{ state: "failed" }]);
    expect((await json("downloads")).downloads).toHaveLength(4);
    const { opened } = await json("click", { selector: "#pop" });
    await call({ action: "evaluate", ref_id: opened[0].ref_id, expression: "fetch('/pop')" });
    expect((await json("downloads")).downloads).toHaveLength(4);
    await call({ action: "close", ref_id: opened[0].ref_id });
  });

  it("presses a load-more button until it is gone", async () => {
    expect(await json("load_all", { selector: "#more", interval_ms: 0 })).toMatchObject({ result: "Clicked 3 times. Stopped: element disappeared." });
  });

  it("runs a batch in one tab", async () => {
    const result = await surface.handle("browser_batch", { ref_id: ref, steps: [
      { action: "evaluate", expression: "document.title", as: "title" },
      { action: "type", selector: "#name", text: "%{title}" },
      { action: "click", selector: "#greet" },
      { action: "text", selector: "#out" },
    ] }, {} as never);
    expect((result.content[0] as { text: string }).text).toContain("hi Shop");
  });

  it("goes to another page and says what became of an old ref", async () => {
    const old = await element("Name");
    expect(await json("navigate", { url: `${base}/pop` })).toMatchObject({ title: "Pop" });
    await expect(act("click", { ref: old })).rejects.toThrow(/ref/);
  });

  it("finds elements by role, label and test ID, and says so when one is missing", async () => {
    await act("navigate", { url: `${base}/` });
    await act("evaluate", { expression: "document.querySelector('#tip').dataset.testid = 'the \"tip\"'" });
    await act("type", { label: "name", text: 'a "quoted" \\ name' });
    expect(await json("click", { role: "button", name: "greet" })).toMatchObject({ result: 'Clicked button "greet"' });
    expect(await out()).toBe('hi a "quoted" \\ name');
    await act("hover", { test_id: 'the "tip"' });
    expect(await out()).toBe("over");
    expect((await json("html", { role: "button", name: "Greet", exact: true })).html).toContain('id="greet"');
    expect((await json("text", { role: "heading" })).text).toBe("Shop");
    expect((await json("screenshot", { label: "Size" })).height).toBeLessThan(60);
    await act("drag", { selector: "#from", target: "#to" });
    expect(await out()).toBe("dropped");
    for (const found of [act("html", { role: "button", name: "greet", exact: true }), act("click", { role: "button", name: "Nope" })]) await expect(found).rejects.toThrow(/button (?:"greet"|.*Nope)|'button'.*Nope/);
    expect((await json("evaluate", { role: "button", name: "Greet", expression: "button => button.id" })).value).toBe("greet");
    await act("evaluate", { expression: "document.querySelector('#to').scrollIntoView(); scrollBy(0, 2000)" });
    expect(await json("scroll", { role: "button", name: "Greet" })).toMatchObject({ moved: true, inView: true });
    await expect(act("wait", { role: "button", name: "Nope", timeout_ms: 200 })).rejects.toThrow(/for getByRole\('button'.*Nope/);
    await expect(act("wait", { role: "button", name: "Greet", text: "Shop" })).rejects.toThrow("one thing at a time, not role and text");
    await expect(act("click", { ref: "e1", label: "Name" })).rejects.toThrow("one way, not by ref and label");
    await expect(act("click", { name: "Greet" })).rejects.toThrow("name goes with role");
  });

  it("returns the page it went to, and says what covers an element", async () => {
    expect(await act("navigate", { url: `${base}/missing`, observe: true })).toMatch(/^status: 404 /m);
    const seen = await act("navigate", { url: `${base}/`, observe: true });
    expect(seen).toContain("title: Shop");
    expect(seen).toMatch(/button "Greet" \[ref=/);
    await act("evaluate", { expression: "document.body.insertAdjacentHTML('beforeend', '<div id=\"cover\" style=\"position:fixed;inset:0\">Cookies</div>')" });
    await expect(act("click", { selector: "#greet" })).rejects.toThrow(/id="cover".*Cookies.*covers it: close that/);
  });

  it("names the open tabs when a tab is gone", async () => {
    const other = await open(`${base}/pop`);
    await call({ action: "close", ref_id: other.ref });
    const failed = call({ action: "text", ref_id: other.ref });
    if (kind === "headless") await expect(failed).rejects.toThrow("list your tabs");
    else await expect(failed).rejects.toThrow(new RegExp(`Tab ${other.ref} is not open\\. Open tabs:\\n(.*\\n)*${ref} "Shop"`));
  });

  it("leaves no tab behind when a page cannot be reached", async () => {
    const tabs = async () => JSON.parse(await call({ action: "tabs", ...(kind === "headless" ? { browser: "qa" } : {}) })).tabs.length;
    const before = await tabs();
    await expect(open("http://127.0.0.1:1/")).rejects.toThrow("ERR_");
    expect(await tabs()).toBe(before);
  });
});
