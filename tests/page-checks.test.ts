import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { HeadlessBrowsers } from "../src/browser/headless.js";
import type { Accessibility, Speed } from "../src/browser/page-checks.js";

const CLEAN = "<!doctype html><html lang=en><meta name=viewport content='width=device-width'><title>Shop</title><h1>Shop</h1><p>Hats and shoes.</p><label>Name <input></label><button>Buy</button>";
const FAULTS: Array<[string, string, string]> = [
  ["Images must have alternative text", "#photo", "<img id=photo src='data:image/gif;base64,R0lGODlhAQABAAAAACw='>"],
  ["Buttons must have discernible text", "#blank", "<button id=blank></button>"],
  ["Form elements must have labels", "#bare", "<input id=bare>"],
  ["color contrast", "#pale", "<p id=pale style='color: #ccc; background: #fff'>Hard to read</p>"],
  ["Links must have discernible text", "#nowhere", "<a id=nowhere href='/x'></a>"],
];
const SLOW: Array<[string, string, string]> = [
  ["scripts blocked the page", "", "<script>requestAnimationFrame(() => setTimeout(() => { const end = Date.now() + 500; while (Date.now() < end); }, 100))</script>"],
  ["it jumped while the page was in use", "#below", "<div id=slot></div><div id=below style='height: 400px; background: silver'>Below</div><script>setTimeout(() => { slot.style.height = '300px'; }, 300)</script>"],
  ["the main content came late", "#late", "<div id=box></div><script>setTimeout(() => { box.innerHTML = '<h2 id=late style=\"font-size: 90px\">The main thing on this page</h2>'; }, 2700)</script>"],
  ["the server answered late", "", "<!--wait-->"],
  ["nothing showed for a long time", "", "<link rel=stylesheet href='/slow.css'>"],
];

describe("the accessibility and speed checks", { timeout: 60_000 }, () => {
  const browsers = new HeadlessBrowsers();
  const pages = new Map<string, string>();
  let server: Server;
  let base: string;
  beforeAll(async () => {
    server = createServer((request, response) => {
      const url = request.url ?? "";
      const body = pages.get(url) ?? "";
      const slow = url === "/slow.css" ? 2000 : body.includes("<!--wait-->") ? 1000 : 0;
      setTimeout(() => response.writeHead(200, { "content-type": url.endsWith(".css") ? "text/css" : "text/html" }).end(body), slow);
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    await browsers.closeAll();
    server.close();
  });
  const check = async <T>(action: string, body: string, fields = {}, wait = 0): Promise<T> => {
    const path = `/${pages.size}`;
    pages.set(path, body);
    let refId = "";
    await browsers.batch({ name: "checks", fields: { url: base + path } }, async (ref) => { refId = ref; });
    if (wait) await browsers.run("wait", refId, { ms: wait });
    try {
      return await browsers.run(action, refId, fields) as unknown as T;
    } finally {
      await browsers.run("close", refId, {});
    }
  };

  it("finds nothing on a clean page", async () => {
    expect((await check<Accessibility>("accessibility", CLEAN, { strict: true })).problems).toEqual([]);
    const speed = await check<Speed>("speed", CLEAN, { strict: true });
    expect(speed).toMatchObject({ problems: [], layout_shift: 0 });
    expect(speed.first_paint_ms).toBeGreaterThan(0);
    expect(speed.main_content).toContain("Shop");
    expect(speed.loaded_ms).toBeGreaterThan(0);
  });

  it.each(FAULTS)("finds: %s at %s, with a way to fix it", async (problem, selector, html) => {
    const { problems } = await check<Accessibility>("accessibility", CLEAN + html);
    expect(problems).toHaveLength(1);
    expect(problems[0].problem).toContain(problem);
    expect(problems[0].selector).toBe(selector);
    expect(problems[0].detail).toBeTruthy();
  });

  it("checks one element, and leaves the page's own axe and loader alone", async () => {
    const page = `${CLEAN}<script>window.axe = 'mine'; window.define = () => { throw new Error('used') }; window.define.amd = {};</script><div id=part><button id=in style='width: 50px; height: 50px'></button></div><button id=out style='width: 50px; height: 50px'></button><img src=x alt=ok onerror="document.title = window.axe">`;
    expect((await check<Accessibility>("accessibility", page, { selector: "#part" })).problems.map(({ selector }) => selector)).toEqual(["#in"]);
    await expect(check("accessibility", page, { strict: true })).rejects.toThrow("2 accessibility problems");
  });

  it("says which frames it did not look into", async () => {
    const page = `${CLEAN}<iframe title=one src="about:blank"></iframe><div id=host></div><script>host.attachShadow({ mode: "open" }).innerHTML = '<iframe title=two src="about:blank"></iframe>'</script>`;
    expect((await check<Accessibility>("accessibility", page)).frames_not_checked).toBe(2);
    expect((await check<Accessibility>("accessibility", page, { selector: "[title=one]" })).frames_not_checked).toBe(1);
    expect((await check<Accessibility>("accessibility", page, { selector: "#host" })).frames_not_checked).toBe(1);
  });

  it("does not set off a page's own axe setter", async () => {
    const page = `${CLEAN}<script>Object.defineProperty(window, "axe", { configurable: true, get: () => "mine", set: () => { document.body.innerHTML += "<button></button>"; } })</script>`;
    expect((await check<Accessibility>("accessibility", page)).problems).toEqual([]);
  });

  it("does not count work long after the load, and says when sizes or requests are missing", async () => {
    const later = await check<Speed>("speed", `${CLEAN}<script>setTimeout(() => { for (const end = Date.now() + 500; Date.now() < end;); }, 5600)</script>`, {}, 6500);
    expect(later).toMatchObject({ blocked_ms: 0, problems: [] });
    expect(later).not.toHaveProperty("more_requests");
    const many = await check<Speed>("speed", `${CLEAN}<script>for (let i = 0; i < 300; i++) fetch("/x" + i); fetch(location.origin.replace("127.0.0.1", "localhost") + "/far", { mode: "no-cors" })</script>`, {}, 3000);
    expect(many).toMatchObject({ more_requests: true, requests: 251 });
    const far = await check<Speed>("speed", `${CLEAN}<script>fetch(location.origin.replace("127.0.0.1", "localhost") + "/far", { mode: "no-cors" })</script>`, {}, 1000);
    expect(far.sizes_unknown).toBe(1);
  });

  it.each(SLOW)("finds: %s", async (problem, selector, html) => {
    const body = problem.startsWith("nothing") ? `<!doctype html><title>Slow</title>${html}<h1>Shop</h1>` : CLEAN + html;
    const { problems } = await check<Speed>("speed", body, {}, 3000);
    expect(problems.map((found) => found.problem)).toContain(problem);
    if (selector) expect(problems.find((found) => found.problem === problem)!.selector).toBe(selector);
  });
});
