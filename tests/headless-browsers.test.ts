import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HeadlessBrowsers } from "../src/browser/headless.js";
import { connectBrowser } from "./browser-client.js";

const PAGE = `<title>Shop</title><h1>Shop</h1>
<label>Name <input id="name" value="old"></label>
<label>Size <select id="size"><option value="s">Small</option><option value="l">Large</option></select></label>
<button id="buy" onclick="document.getElementById('out').textContent = 'Bought ' + document.getElementById('name').value; console.error('no stock')">Buy</button>
<button id="ask" onclick="document.getElementById('out').textContent = confirm('Sure?') ? 'Yes' : 'No'">Ask</button>
<a href="/next">Next page</a><p id="out">Nothing yet</p>`;

let server: http.Server;
const home = mkdtempSync(join(tmpdir(), "headless-home-"));
let base: string;

beforeAll(async () => {
  server = http.createServer((request, response) => {
    response.setHeader("content-type", "text/html");
    if (request.url === "/login") response.setHeader("set-cookie", "who=me; Path=/");
    if (request.url === "/who") return void response.end(`<p>cookie:${request.headers.cookie ?? "none"}</p>`);
    if (request.url === "/never") return;
    if (request.url === "/missing") return void response.writeHead(404).end("<title>Missing</title><p>No such page</p>");
    if (request.url === "/pending") return void response.end("<title>Pending</title><p>Loading</p><script>fetch('/never')</script>");
    if (request.url === "/opener") return void response.end("<title>Opener</title><script>window.open('/next')</script>");
    if (request.url === "/asks") return void response.end("<title>Asks</title><script>window.open('/next'); fetch('/never'); setTimeout(() => alert('Hi'), 500)</script>");
    if (request.url === "/asks-first") return void response.end("<title>Asks</title><script>window.open('/next'); alert('Hi')</script>");
    if (request.url === "/closer") return void response.end("<title>Closer</title><script>window.open('/closes')</script>");
    if (request.url === "/closes") return void response.end(`<title>Closes</title><button onclick="window.close()">Close</button>`);
    if (request.url === "/many") return void response.end(`<title>Many</title><script>for (let n = 0; n < 30; n++) window.open('/next?' + n + 'x'.repeat(6000))</script>${"<p>a line of text that fills the answer</p>".repeat(900)}`);
    if (request.url?.startsWith("/next?")) return void response.end("<title>Next</title>");
    if (request.url === "/tabs") return void response.end(`<title>Tabs</title><a href="/next" target="_blank">New tab</a>`);
    if (request.url === "/next") return void response.end("<title>Next</title><h1>Next page</h1>");
    if (request.url === "/long") return void response.end(`<title>Long</title>${"<p>line</p>".repeat(400)}`);
    response.end(PAGE);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

afterAll(() => {
  server.closeAllConnections();
  server.close();
  rmSync(home, { recursive: true, force: true });
});

const connect = (env: Record<string, string> = {}) => connectBrowser(home, env);

const refOf = (page: string) => page.match(/^ref_id: (\S+)$/m)![1];
const element = (page: string, line: string) => page.split("\n").find((text) => text.includes(line))!.match(/\[ref=(\w+)\]/)![1];

describe("named headless browsers", () => {
  it("opens, reads, acts on and closes a page without the user's Chrome", async () => {
    const { ok, fail, close } = await connect();
    const page = await ok({ action: "open", browser: "qa", url: base });
    const ref_id = refOf(page);
    expect(ref_id).toMatch(/^qa\/t[0-9a-f]+$/);
    expect(page).toContain("title: Shop");

    await ok({ action: "type", ref_id, ref: element(page, 'textbox "Name"'), text: "tea" });
    await ok({ action: "select", ref_id, selector: "#size", values: ["l"] });
    const clicked = JSON.parse(await ok({ action: "click", ref_id, ref: element(page, 'button "Buy"') }));
    expect(clicked).toMatchObject({ ref_id, result: expect.stringMatching(/^Clicked e\d+$/), title: "Shop" });
    expect(await ok({ action: "find", ref_id, pattern: "bought" })).toContain("Bought tea");
    expect(JSON.parse(await ok({ action: "evaluate", ref_id, expression: "document.querySelector('#size').value" })).value).toBe("l");
    expect(JSON.parse(await ok({ action: "console", ref_id, errors: true }))).toMatchObject({ entries: 1, console: expect.stringContaining("no stock") });
    expect(JSON.parse(await ok({ action: "html", ref_id, selector: "#out" })).html).toBe('<p id="out">Bought tea</p>');
    expect(JSON.parse(await ok({ action: "text", ref_id, selector: "#out" })).text).toBe("Bought tea");

    expect(JSON.parse(await ok({ action: "click", ref_id, selector: "#ask" })).dialog).toEqual({ type: "confirm", message: "Sure?" });
    for (const blocked of [{ action: "open" }, { action: "find", pattern: "x" }, { action: "screenshot" }, { action: "text" }, { action: "links" }]) {
      expect(await fail({ ...blocked, ref_id })).toMatch(/A dialog is open \(confirm: "Sure\?"\), so .*Answer it with the dialog action/);
    }
    for (const blocked of [{ action: "wait", ms: 1 }, { action: "navigate", url: base }, { action: "resize", width: 800, height: 600 }, { action: "html" }]) {
      expect(await fail({ ...blocked, ref_id })).toContain("a dialog is open");
    }
    await ok({ action: "dialog", ref_id, accept: true });
    await ok({ action: "wait", ref_id, text: "Yes" });

    const shot = JSON.parse(await ok({ action: "screenshot", ref_id }));
    expect(shot).toMatchObject({ width: 1280, height: 720, file: expect.stringMatching(/\.png$/) });
    await ok({ action: "press_key", ref_id, selector: "a", key: "Return" });
    expect(await ok({ action: "open", ref_id })).toContain("title: Next");

    expect(await fail({ action: "click", ref_id, id: 3 })).toContain('"ref":"e12"');
    expect(await fail({ action: "raw", ref_id, method: "Browser.close" })).toContain("raw takes a CDP method in one of");
    expect(await fail({ action: "open", ref_id, browser: "qa", url: base })).toContain("not both");
    await ok({ action: "close", ref_id });
    expect(await fail({ action: "open", ref_id })).toContain("no tab");
    expect(JSON.parse(await ok({ action: "tabs", browser: "qa" })).tabs).toEqual([]);
    await ok({ action: "stop", browser: "qa" });
    expect(await fail({ action: "tabs", browser: "qa" })).toContain('"qa" was closed');
    expect(existsSync(shot.file)).toBe(true);
    rmSync(shot.file);
    await close();
  }, 60_000);

  it("says when the server answered with an error, and what an action could not find", { timeout: 30_000 }, async () => {
    const { ok, fail, close } = await connect();
    const page = await ok({ action: "open", browser: "qa", url: `${base}/missing` });
    expect(page).toContain("status: 404");
    expect(await ok({ action: "open", ref_id: refOf(page) })).not.toContain("status:");
    expect(await fail({ action: "click", ref_id: refOf(page), selector: "#nope" })).toContain("nothing on the page matches locator('#nope')");
    expect(await fail({ action: "html", ref_id: refOf(page), selector: "#nope" })).toMatch(/nothing on the page matches "#nope"$/);
    await close();
  });

  it("reads long pages in parts and local files", async () => {
    const { ok, close } = await connect();
    const first = await ok({ action: "open", browser: "qa", url: `${base}/long`, response_length: "short" });
    const next = Number(first.match(/^next_lineno: (\d+)$/m)![1]);
    expect(await ok({ action: "open", ref_id: refOf(first), lineno: next })).toContain(`lines: ${next}-`);
    const dir = mkdtempSync(join(tmpdir(), "headless-file-"));
    writeFileSync(join(dir, "page.html"), "<title>Local</title>");
    expect(await ok({ action: "open", browser: "qa", url: `file://${dir}/page.html` })).toContain("title: Local");
    rmSync(dir, { recursive: true });
    await close();
  }, 60_000);

  it("keeps cookies apart by name and by agent", async () => {
    const [one, two] = await Promise.all([connect(), connect()]);
    await one.ok({ action: "open", browser: "qa", url: `${base}/login` });
    expect(await one.ok({ action: "open", browser: "qa", url: `${base}/who` })).toContain("cookie:who=me");
    expect(await one.ok({ action: "open", browser: "other", url: `${base}/who` })).toContain("cookie:none");
    expect(await two.ok({ action: "open", browser: "qa", url: `${base}/who` })).toContain("cookie:none");
    await Promise.all([one.close(), two.close()]);
  }, 60_000);

  it("names the headless option when there is no Chrome to connect to, and never opens one by itself", async () => {
    const { ok, fail, close } = await connect();
    for (const args of [{ action: "tabs" }, { action: "start" }, { action: "open", url: base }]) {
      expect(await fail(args)).toContain('"browser":"qa"');
    }
    expect(await fail({ action: "tabs", browser: "qa" })).toContain('No headless browser named "qa" is open');
    expect(await fail({ action: "wait", ref_id: "123", ms: 5 })).toContain('"browser":"qa"');
    expect(await fail({ action: "click", ref_id: "123", id: 5 })).toBe('Unknown argument(s): id. Elements are named by ref now, such as "ref":"e12", from open or find.');
    expect(await fail({ action: "open", browser: "chrome", url: base })).toContain("reserved");
    expect(await fail({ action: "open", browser: "a/b", url: base })).toContain("must be a name");
    expect(await fail({ action: "open", browser: "qa", url: "http://127.0.0.1:1/" })).toMatch(/^(?!.*page\.goto).*ERR_/s);
    expect(await fail({ action: "tabs", browser: "qa" })).toContain("closed");
    expect(await ok({ action: "help" })).toContain("headless");
    await close();
  }, 60_000);

  it("closes a name after its idle time but not during a call, and says why", async () => {
    const browsers = new HeadlessBrowsers({ idleMs: 700 });
    const page = await browsers.open("qa", { url: base }) as string;
    await browsers.run("wait", refOf(page), { ms: 1500 });
    expect(browsers.list()).toEqual(["qa"]);
    await new Promise((resolve) => setTimeout(resolve, 1500));
    expect(browsers.list()).toEqual([]);
    await expect(browsers.run("open", refOf(page), {})).rejects.toThrow(/was closed after .* without use/);
    expect(await browsers.open("qa", { url: base })).toContain("title: Shop");
    await browsers.closeAll();
  }, 60_000);

  it("keeps a name whose tabs Chrome has not confirmed closed, so closing it again works", async () => {
    const browsers = new HeadlessBrowsers();
    try {
      await browsers.open("one", { url: base });
      await browsers.open("two", { url: base });
      const { tabs } = (browsers as unknown as { engine: { tabs: { closeOwner: (at: { owner: string }) => Promise<unknown> } } }).engine;
      const { closeOwner } = tabs;
      tabs.closeOwner = async () => { throw new Error("not confirmed"); };
      await expect(browsers.close("one")).rejects.toThrow("not confirmed");
      expect(browsers.list().sort()).toEqual(["one", "two"]);
      tabs.closeOwner = closeOwner;
      await browsers.close("one");
      expect(browsers.list()).toEqual(["two"]);
    } finally {
      await browsers.closeAll();
    }
  });

  it("keeps no name whose only opens failed", async () => {
    const browsers = new HeadlessBrowsers({ executablePath: "/nowhere/chrome" });
    const opens = await Promise.allSettled(["a", "a", "b"].map((name) => browsers.open(name, { url: base })));
    expect(opens.map(({ status }) => status)).toEqual(["rejected", "rejected", "rejected"]);
    expect(browsers.list()).toEqual([]);
  }, 60_000);

  it("says when a page is still loading, and names the tabs a page opens", async () => {
    const { ok, close } = await connect();
    const pending = await ok({ action: "open", browser: "qa", url: `${base}/pending` });
    expect(pending).toContain("settled: false");
    expect(await ok({ action: "open", browser: "qa", url: base })).not.toContain("settled");
    expect(JSON.parse(await ok({ action: "navigate", ref_id: refOf(pending), url: `${base}/pending` })).settled).toBe(false);
    const page = await ok({ action: "open", browser: "qa", url: `${base}/tabs` });
    const { opened } = JSON.parse(await ok({ action: "click", ref_id: refOf(page), ref: element(page, "New tab") }));
    expect(opened).toEqual([{ ref_id: expect.stringMatching(/^qa\/t/), url: `${base}/next` }]);
    expect(await ok({ action: "open", ref_id: opened[0].ref_id })).toContain("Next page");
    const opener = await ok({ action: "open", browser: "other", url: `${base}/opener` });
    const popup = opener.match(/^opened: (other\/t\w+) (\S+)$/m)!;
    expect(popup[2]).toBe(`${base}/next`);
    expect(await ok({ action: "tabs", browser: "other" })).toContain(popup[1]);
    expect(await ok({ action: "open", ref_id: popup[1] })).toContain("Next page");
    await close();
  }, 60_000);

  it("names opened tabs beside a dialog, and keeps many of them within the answer's limit", async () => {
    const { ok, fail, close } = await connect();
    const asks = JSON.parse(await ok({ action: "open", browser: "qa", url: `${base}/asks` }));
    expect(asks).toMatchObject({ dialog: { message: "Hi" }, opened: [{ ref_id: expect.stringMatching(/^qa\/t/), url: `${base}/next` }] });
    const first = JSON.parse(await ok({ action: "open", browser: "first", url: `${base}/asks-first` }));
    expect(first.dialog.message).toBe("Hi");
    const answered = JSON.parse(await ok({ action: "dialog", ref_id: first.ref_id, accept: true }));
    expect(answered.opened).toEqual([{ ref_id: expect.stringMatching(/^first\/t/), url: `${base}/next` }]);
    const many = await ok({ action: "open", browser: "many", url: `${base}/many`, response_length: "long" });
    expect(Buffer.byteLength(many)).toBeLessThanOrEqual(38_000);
    expect(many.match(/^opened: many\/t/gm)).toHaveLength(10);
    expect(many).toContain("opened_more: 20 (use tabs to list them)");
    const listed = new Set<string>();
    let answers = 0;
    for (let offset: number | undefined = 0; offset !== undefined; answers++) {
      const text = await ok({ action: "tabs", browser: "many", offset });
      expect(Buffer.byteLength(text)).toBeLessThanOrEqual(38_000);
      const page = JSON.parse(text);
      for (const tab of page.tabs) listed.add(tab.ref_id);
      offset = page.next_offset;
    }
    expect(answers).toBeGreaterThan(1);
    expect(listed.size).toBe(31);
    const closes = (await ok({ action: "open", browser: "many", url: `${base}/closer` })).match(/^opened: (\S+)/m)![1];
    const closed = await ok({ action: "click", ref_id: closes, selector: `button${" ".repeat(60_000)}` });
    expect(JSON.parse(closed).closed).toBe(true);
    expect(closed.length).toBeLessThan(1_000);
    const name = "x".repeat(60_000);
    for (const args of [{ action: "start", browser: name }, { action: "tabs", browser: name }, { action: "stop", browser: name }, { action: "open", ref_id: `${name}/t1` }]) {
      expect((await fail(args)).length).toBeLessThan(1_000);
    }
    expect((await fail({ action: "open", ref_id: `many/${name}` })).length).toBeLessThan(1_000);
    expect((await fail({ action: "click", ref_id: [...listed][0], ref: name })).length).toBeLessThan(1_000);
    expect((await fail({ action: "wait", ref_id: [...listed][0], selector: `#${name}`, timeout_ms: 100 })).length).toBeLessThan(5_000);
    expect((await fail({ action: "evaluate", ref_id: [...listed][0], expression: `throw new Error("${name}")` })).length).toBeLessThan(5_000);
    expect((await fail({ action: "navigate", ref_id: [...listed][0], url: `nowhere:${name}` })).length).toBeLessThan(5_000);
    const long = await ok({ action: "navigate", ref_id: [...listed][0], url: `data:text/html,${"x".repeat(60_000)}` });
    expect(Buffer.byteLength(long)).toBeLessThanOrEqual(38_000);
    await close();
  }, 60_000);

  it("leaves headless browsers open when the user's Chrome connection is stopped", async () => {
    const { ok, close } = await connect();
    expect(await ok({ action: "start", browser: "qa" })).toContain("open a page in it");
    const ref_id = refOf(await ok({ action: "open", browser: "qa", url: base }));
    await ok({ action: "stop" });
    expect(await ok({ action: "open", ref_id })).toContain("title: Shop");
    await close();
  }, 60_000);

  it.each(["stop", "SIGTERM", "SIGKILL", "disconnect"])("leaves nothing behind after %s while Chrome is starting", async (end) => {
    const dir = mkdtempSync(join(tmpdir(), "headless-start-"));
    const { ok, close, pid } = await connect({ TMPDIR: dir });
    const opening = ok({ action: "open", browser: "qa", url: base }).then(() => "opened", () => "failed");
    await expect.poll(() => readdirSync(dir).some((name) => name.startsWith("agent-hands-browsers")), { timeout: 5000, interval: 5 }).toBe(true);
    if (end === "stop") await ok({ action: "stop", browser: "qa" });
    else if (end !== "disconnect") process.kill(pid, end as NodeJS.Signals);
    if (end !== "stop") await close();
    expect(await opening).toBe("failed");
    await expect.poll(() => readdirSync(dir).filter((name) => /playwright|agent-hands-browsers|com.google|^bt-/.test(name)), { timeout: 10_000 }).toEqual([]);
    expect(execFileSync("ps", ["-axww", "-o", "args="], { encoding: "utf8" })).not.toContain(`--browser-tabs-files=${dir}`);
    if (end === "stop") await close();
    rmSync(dir, { recursive: true });
  }, 60_000);

  it.each(["SIGTERM", "SIGKILL", "disconnect"])("leaves no Chrome or folder behind after %s", async (end) => {
    const dir = mkdtempSync(join(tmpdir(), "headless-end-"));
    const { ok, close, pid } = await connect({ TMPDIR: dir });
    await ok({ action: "open", browser: "qa", url: base });
    const folders = () => readdirSync(dir).filter((name) => /playwright|agent-hands-browsers|com.google|^bt-/.test(name));
    expect(folders().length).toBeGreaterThan(1);
    if (end !== "disconnect") process.kill(pid, end as NodeJS.Signals);
    await close();
    await expect.poll(folders, { timeout: 10_000 }).toEqual([]);
    rmSync(dir, { recursive: true });
  }, 60_000);
});
