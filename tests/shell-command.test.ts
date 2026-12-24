import { execFile, spawn } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { runningVersion } from "../src/version.js";

const main = resolve("dist/shell/main.js");
const cleanups: Array<() => Promise<void>> = [];
type Ran = { code: number; out: string; err: string };

function shell(home = mkdtempSync(join(tmpdir(), "zab-"))) {
  const inherited = Object.entries(process.env).filter(([name]) => !name.startsWith("AGENT_BROWSER_"));
  const env: NodeJS.ProcessEnv = { ...Object.fromEntries(inherited), HOME: home, AGENT_HANDS_BROWSER_DIR: join(home, "run") };
  const run = (...args: string[]) => new Promise<Ran>((done) => {
    execFile(process.execPath, [main, ...args], { env, cwd: home }, (error, out, err) => done({ code: error ? Number(error.code) : 0, out: out.trim(), err: err.trim() }));
  });
  const ok = async (...args: string[]) => {
    const ran = await run(...args);
    if (ran.code !== 0) throw new Error(`${args.join(" ")}: ${ran.err}`);
    return ran.out;
  };
  const socket = join(home, "run", "browser.sock");
  const processes = () => new Promise<Array<{ pid: number; parent: number; command: string }>>((done, fail) => {
    execFile("ps", ["-axo", "pid=,ppid=,command="], { maxBuffer: 64 << 20 }, (error, out) => error ? fail(error) : done(out.split("\n").flatMap((line) => {
      const [, pid, parent, command] = line.match(/^\s*(\d+)\s+(\d+)\s+(.*)$/) ?? [];
      return pid ? [{ pid: Number(pid), parent: Number(parent), command }] : [];
    })));
  });
  const background = () => new Promise<number[]>((done) => {
    execFile("lsof", ["-t", socket], (_, out) => done(out.split("\n").filter(Boolean).map(Number)));
  });
  const chromeOf = async (pid: number) => (await processes()).filter((entry) => entry.parent === pid && !entry.command.startsWith("/bin/sh")).map((entry) => entry.pid);
  const watchersOf = async (pid: number) => (await processes()).filter((entry) => entry.parent === pid && entry.command.startsWith("/bin/sh")).map((entry) => entry.pid);
  const end = async () => {
    if (!existsSync(home)) return;
    await run("close", "--all");
    await vi.waitFor(() => expect(existsSync(socket)).toBe(false), 5_000);
    rmSync(home, { recursive: true, force: true });
  };
  cleanups.push(end);
  return { home, env, run, ok, socket, background, chromeOf, watchersOf, end };
}

const gone = (pids: number[], within = 10_000) => vi.waitFor(() => {
  for (const pid of pids) expect(() => process.kill(pid, 0)).toThrow();
}, within);

describe.concurrent("the z-agent-browser command", { timeout: 60_000 }, () => {
  let shop: http.Server;
  let other: http.Server;
  let base: string;
  let away: string;
  const heard: Array<{ site: string; url: string; token?: string; agent?: string; cookie?: string }> = [];

  beforeAll(async () => {
    const serve = (site: string, answer: (url: string, response: http.ServerResponse, request: http.IncomingMessage) => void) => new Promise<http.Server>((ready) => {
      const server = http.createServer((request, response) => {
        heard.push({ site, url: request.url!, token: request.headers.authorization, agent: request.headers["user-agent"], cookie: request.headers.cookie });
        answer(request.url!, response, request);
      }).listen(0, "127.0.0.1", () => ready(server));
    });
    const at = (server: http.Server) => `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`;
    other = await serve("other", (_, response) => {
      response.setHeader("access-control-allow-origin", "*");
      response.end("<title>Other</title>");
    });
    away = at(other);
    shop = await serve("shop", (url, response, request) => {
      if (url === "/api") return void response.end(JSON.stringify({ cookie: request.headers.cookie }));
      if (url === "/report") return void response.writeHead(200, { "content-disposition": 'attachment; filename="report.csv"' }).end("a,b");
      if (url === "/broken") return void response.writeHead(500).end("no");
      if (url === "/form") {
        response.writeHead(200, { "content-type": "text/html", "set-cookie": "sid=42" });
        return void response.end(`<title>Form</title><button>Open</button><section aria-label="Folder"><button onclick="opened.textContent = 'in Folder'">Open</button></section><p id="opened"></p>
          <label>Email <input id="email"></label><input type="file"><button data-testid="save" onclick="saves.textContent += 'x'">Save changes</button><p id="saves"></p><p hidden>Saved</p><p id="note"></p>`);
      }
      if (url === "/leave") return void response.writeHead(302, { location: `${away}/landed` }).end();
      if (url === "/login") response.setHeader("set-cookie", "sid=42; Max-Age=3600");
      response.setHeader("content-type", "text/html");
      response.end(`<title>Shop</title><label>Name <input id="name"></label><button onclick="out.textContent = 'Bought ' + document.getElementById('name').value; console.log('sold')">Buy</button>
        <button onclick="out.textContent = String(confirm('Sure?'))">Ask</button><a href="${away}/popup" target="_blank">More</a><p id="out">Nothing</p><div><p>Bare</p></div>`);
    });
    base = at(shop);
  });

  afterAll(async () => {
    await Promise.all(cleanups.map((end) => end()));
    for (const server of [shop, other]) {
      server.closeAllConnections();
      server.close();
    }
  });

  it("checks accessibility and speed", async () => {
    const { ok, run } = shell();
    await ok("open", "data:text/html,<html lang=en><title>Shop</title><h1>Shop</h1>");
    expect(await ok("accessibility")).toBe("✓ No accessibility problems");
    expect(await ok("speed", "--strict")).toMatch(/^Server answered: [\s\S]*Main content: [\s\S]*✓ No speed problems$/);
    await ok("eval", "document.body.insertAdjacentHTML('beforeend', '<button id=b style=\"width: 40px; height: 40px\"></button>') ?? 0");
    expect(await ok("accessibility", "#b")).toContain("✗ Buttons must have discernible text (critical): button\n  #b\n  ");
    expect((await run("accessibility", "--strict")).err).toContain("1 accessibility problem. #b");
  }, 60_000);

  it("films a page as one picture", async () => {
    const { ok, run, home } = shell();
    await ok("open", "data:text/html,<title>Film</title><button onclick=\"document.title='clicked'\">Go</button>");
    expect(await ok("film", "go.png", "--click", "text=Go", "--for", "600", "--frames", "3")).toMatch(/^✓ 3 pictures over 0\.6 s, saved to .*go\.png\n {2}/);
    expect(readFileSync(join(home, "go.png")).readUInt32BE(16)).toBe(3 * 392 + 8);
    expect(await ok("get", "title")).toBe("clicked");
    expect((await run("film", "go.jpg")).err).toContain("saved as a .png");
    expect((await run("film", "--frames", "1")).err).toContain("2 to 12 frames");
  }, 60_000);

  it("acts as a phone, in new tabs too, until told otherwise", async () => {
    const { ok, run, home } = shell();
    const facts = async () => JSON.parse(await ok("eval", "[screen.width, devicePixelRatio, navigator.maxTouchPoints, navigator.platform]"));
    expect(await ok("set", "device", "iPhone", "15")).toBe("✓ iPhone 15, 393x659");
    await ok("open", base);
    expect(await facts()).toEqual([393, 3, 5, "iPhone"]);
    await ok("tab", "new", base);
    expect(await facts()).toEqual([393, 3, 5, "iPhone"]);
    const file = join(home, "phone.png");
    await ok("screenshot", file);
    expect(readFileSync(file).readUInt32BE(16) % 3).toBe(0);
    expect((await facts())[1]).toBe(3);
    expect(await ok("set", "network", "slow", "4g")).toBe("✓ iPhone 15, 393x659; network slow 4g");
    expect(await run("set", "device", "iPhone", "99")).toMatchObject({ code: 1, err: expect.stringContaining("Close to it: ") });
    await ok("set", "network", "none");
    expect(await ok("set", "device", "none")).toBe("✓ Back to a normal desktop page");
    expect(await ok("eval", "innerWidth")).toBe("1280");
    await ok("close");
  });

  it("checks the layout of the page and of one element", async () => {
    const { ok, run } = shell();
    await ok("open", base);
    expect(await ok("layout", "--strict")).toBe("✓ No layout problems");
    await ok("eval", "document.body.insertAdjacentHTML('beforeend', '<div id=cut style=\"width: 40px; white-space: nowrap; overflow: hidden\">Far too long for this</div>')");
    expect(await ok("layout")).toMatch(/^✗ text is cut off: div "Far too long for this", 40x\d+ at \d+,\d+\n  #cut\n  \d+px of its width is hidden$/);
    expect(await ok("layout", "#cut")).toContain("overflow: hidden");
    expect(await run("layout", "--strict")).toMatchObject({ code: 1, err: expect.stringContaining("1 layout problem. #cut: text is cut off") });
    await ok("close");
  });

  it("compares screenshots, and never writes over the earlier one", async () => {
    const { home, ok, run } = shell();
    await ok("open", base);
    await ok("screenshot", "before.png");
    symlinkSync(join(home, "before.png"), join(home, "link.png"));
    const earlier = readFileSync(join(home, "before.png"));
    expect(await ok("screenshot", "now.png", "--compare", "before.png", "--max-changed", "0")).toContain("Nothing changed");
    for (const name of ["before.png", "link.png"]) expect((await run("screenshot", name, "--compare", "before.png")).err).toContain("would write over the picture");
    writeFileSync(join(home, "now-changes.png"), earlier);
    expect((await run("screenshot", "now.png", "--compare", "now-changes.png")).err).toContain("would write over the picture");
    expect(readFileSync(join(home, "before.png")).equals(earlier)).toBe(true);
    await ok("eval", "document.body.style.background = 'rgb(240, 250, 255)'");
    expect(await ok("screenshot", "later.png", "--compare", "before.png")).toMatch(/% changed\. Marked: .*later-changes\.png\n  \d+x\d+ at 0,0/);
    expect((await run("screenshot", "later.png", "--compare", "before.png", "--max-changed", "5"))).toMatchObject({ code: 1, err: expect.stringContaining("more than 5%") });
    await ok("close");
  });

  it("tests a page from open to close and leaves nothing running", async () => {
    const { home, ok, run, background, chromeOf, end } = shell();
    expect(await ok("status")).toBe("○ Browser not running");
    expect(existsSync(join(home, "run"))).toBe(false);
    expect((await run("snapshot")).err).toContain("Start with: z-agent-browser open <url>");
    expect(await ok("open", base)).toBe(`✓ Shop\n  ${base}/`);
    const [server] = await background();
    const chrome = await chromeOf(server);
    expect(chrome.length).toBeGreaterThan(0);

    const tree = await ok("snapshot", "-i");
    const ref = (name: string) => `@${tree.match(new RegExp(`"${name}".*\\[ref=(e\\d+)\\]`))![1]}`;
    expect(tree).not.toContain("Bare");
    await ok("fill", ref("Name"), "tea");
    await ok("click", ref("Buy"));
    expect(await ok("get", "text", "#out")).toBe("Bought tea");
    expect(await ok("snapshot", "-i")).toMatch(/- button "Buy" \[ref=e\d+\] \[active\]\n/);
    expect(await ok("eval", "({ a: [1] })")).toBe(JSON.stringify({ a: [1] }, null, 2));
    expect(await ok("console")).toBe(`[log] sold (${base}/:1)`);
    expect(await ok("--json", "get", "title")).toBe('{"success":true,"data":{"title":"Shop"}}');
    expect(await ok("screenshot", "shot.png")).toBe(`✓ Screenshot saved to ${join(realpathSync(home), "shot.png")}`);
    expect(readFileSync(join(home, "shot.png")).subarray(1, 4).toString()).toBe("PNG");
    expect(await run("get", "value", "#nope")).toMatchObject({ code: 1, err: '✗ Nothing on the page matches "#nope".' });

    expect(await run("click", ref("Ask"))).toMatchObject({ code: 0, err: expect.stringContaining('The page showed confirm "Sure?", which was dismissed.') });
    await ok("dialog", "accept");
    await ok("click", ref("Ask"));
    expect(await ok("get", "text", "#out")).toBe("true");

    expect((await run("click", ref("More"))).err).toContain("Switch to it with: tab 1");
    expect(await ok("get", "title")).toBe("Shop");
    expect(await ok("tab", "1")).toContain("✓ Other");
    await ok("tab", "close");
    expect(await ok("tab")).toBe(`→ [0] Shop - ${base}/`);

    expect(await ok("close")).toBe("✓ Browser closed");
    await gone([server, ...chrome]);
    await end();
  });

  it("runs every Playwright example in its help as written", async () => {
    const { home, env, ok, run, end } = shell();
    const help = await ok("--help");
    const examples = help.split("Coming from Playwright")[1].split("\n\n")[0].split("\n").slice(1, -2).map((line) => line.slice(42));
    expect(examples).toHaveLength(9);
    writeFileSync(join(home, "data.csv"), "a,b");
    await ok("open", `${base}/form`);
    const said: Record<string, string> = {};
    const asPrinted = (example: string) => new Promise<string>((done, fail) => {
      execFile("/bin/sh", ["-c", `"$NODE" "$MAIN" ${example}`], { env: { ...env, NODE: process.execPath, MAIN: main }, cwd: home }, (error, out, err) => error ? fail(new Error(`${example}: ${err}`)) : done(out));
    });
    for (const example of examples) {
      if (example.startsWith("wait ")) {
        await expect(asPrinted(`${example} --timeout 300`)).rejects.toThrow(/did not come|on the page but hidden/);
        await ok("eval", example.includes("--text") ? "note.textContent = 'Saved'" : "history.pushState(0, '', '/done')");
      }
      said[example.split(" ")[0]] = await asPrinted(example);
    }
    expect(JSON.parse(JSON.parse(said.eval))).toEqual({ cookie: "sid=42" });
    expect(await ok("get", "text", "#saves")).toBe("xx");
    const api = examples.find((example) => example.startsWith("eval "))!.slice(6, -1);
    expect(await run("eval", api.replace("/api", "/broken"))).toMatchObject({ code: 1, err: expect.stringContaining("500") });
    expect(JSON.parse(await ok("eval", "[opened.textContent, email.value, document.querySelector('[type=file]').files[0].name, innerWidth]"))).toEqual(["in Folder", "a@b.c", "data.csv", 390]);
    await end();
  });

  it("runs a script in the open page, stops at a line and leaves the page there", async () => {
    const { env, home, ok, run } = shell();
    const write = (name: string, text: string) => writeFileSync(join(home, name), text);
    write("buy.mjs", `import { chromium } from 'playwright';
const browser = await chromium.launch();
const page = await browser.newPage();
await page.goto('${base}');
await page.getByLabel('Name').fill(process.argv[2] ?? 'none');
await page.getByRole('button', { name: 'Buy' }).click();
console.log(await page.locator('#out').innerText(), process.env.SHOP);
await browser.close();
`);
    expect(await ok("run", "buy.mjs", "--", "nothing")).toContain("Bought nothing undefined");
    env.SHOP = "corner";
    const done = await ok("run", "buy.mjs", "--", "tea");
    expect(done).toContain("state: done, 1 step");
    expect(done).toContain("Bought tea corner");
    expect(await ok("get", "text", "#out")).toBe("Bought tea");
    expect(await ok("run", "buy.mjs", "--until", "6", "--", "jam")).toContain("before line 6");
    expect(await ok("get", "value", "input")).toBe("jam");
    await ok("click", "text=Buy");
    expect(await ok("get", "text", "#out")).toBe("Bought jam");

    write("bad.mjs", "console.log('so far');\nthrow new Error('no stock');");
    const failed = await run("run", "bad.mjs");
    expect(failed.code).toBe(1);
    expect(failed.out + failed.err).toMatch(/bad\.mjs failed[^]*so far[^]*no stock/);
    expect((await run("run", "gone.mjs")).err).toContain("There is no script at");
    expect((await run("run", "buy.mjs", "tea")).err).toContain("go after --");
  });

  it("runs a saved workflow, leaves the page open where it stops, and goes on", async () => {
    const { home, ok, run, end } = shell();
    const folder = join(home, ".agent-hands", "workflows");
    mkdirSync(folder, { recursive: true });
    const write = (name: string, value: object) => writeFileSync(join(folder, `${name}.json`), JSON.stringify({ name, ...value }));
    expect(await ok("workflows")).toContain("No workflows in");
    expect((await run("run")).err).toContain("No workflow has run");
    write("buy", { description: "Buys something", inputs: ["item"], steps: [
      { action: "open", url: base },
      { action: "type", label: "Name", text: "%{item}" },
      { action: "click", role: "button", name: "Buy", submits: true },
      { action: "text", selector: "#out", as: "said" },
      { action: "click", role: "button", name: "Ask" },
      { action: "dialog", accept: true },
      { action: "evaluate", expression: "%{said} + ', ' + document.querySelector('#out').textContent + 'x'.repeat(40000)" },
    ] });
    expect(await ok("workflows")).toBe("buy (item), 7 steps: Buys something");

    const paused = await run("run", "buy", "--item", "tea");
    expect(paused).toMatchObject({ code: 1, out: expect.stringContaining("which submits. Check the page, then continue with --allow-submits") });
    expect(await ok("get", "value", "input")).toBe("tea");
    expect(await ok("run", "--continue", "--allow-submits", "--until", "said")).toContain("Bought tea");
    expect(await ok("get", "text", "#out")).toBe("Bought tea");
    const done = await ok("run", "--continue");
    expect(done).toContain("state: done, 7 steps");
    expect(done).toContain("Bought tea, true");
    expect(done).toContain("x".repeat(40_000));
    expect(await ok("tab")).toBe(`→ [0] Shop - ${base}/`);

    write("ask", { steps: [{ action: "open", url: base }, { action: "click", role: "button", name: "Ask" }, { action: "wait", ms: 1 }] });
    expect(await ok("run", "ask", "--until", "2")).toContain("paused after step 2");
    await ok("dialog", "accept");
    expect(await ok("get", "text", "#out")).toBe("true");
    expect((await run("click", "text=Ask")).err).toContain("dismissed");
    await ok("tab", "new", `${base}/form`);
    await ok("run", "--continue");
    expect(await ok("get", "url")).toBe(`${base}/`);
    await ok("tab", "close", "1");

    write("size", { inputs: ["width"], steps: [{ action: "open", url: base }, { action: "resize", width: "%{width}", height: 700 }, { action: "evaluate", expression: "String(innerWidth)", as: "seen" }] });
    writeFileSync(join(home, "sizes.json"), JSON.stringify([{ width: 390 }, { width: "x" }, { width: 800 }]));
    const cases = await run("run", "size", "--cases", "sizes.json");
    expect(cases).toMatchObject({ code: 1, out: expect.stringContaining("2 of 3 cases done") });
    expect(cases.out).toContain('{"seen":"390"}');
    expect(JSON.parse(await ok("--json", "run", "ask", "--until", "1"))).toMatchObject({ success: true, data: { state: "paused", ok: true } });
    await end();
  });

  it("keeps a run going when its command is ended, and shows it to the next one", async () => {
    const { home, env, ok, end } = shell();
    const file = join(home, "slow.json");
    writeFileSync(file, JSON.stringify({ name: "slow", steps: [{ action: "open", url: base }, { action: "wait", ms: 2_500 }, { action: "text", selector: "#out" }] }));
    const child = spawn(process.execPath, [main, "run", file], { env, cwd: home, stdio: "ignore" });
    await vi.waitFor(async () => expect(await ok("session", "list")).toContain("default"), 15_000);
    child.kill("SIGKILL");
    await vi.waitFor(async () => expect(await ok("run")).toContain("state: done, 3 steps"), 15_000);
    await end();
  });

  it("lists requests with ids and prints one with its body, keeping tokens hidden", async () => {
    const { ok, run, end } = shell();
    await ok("network", "route", "**/stock", "--body", '{"left":3}');
    await ok("open", base);
    await ok("eval", 'fetch("/stock", { headers: { Authorization: "Bearer hush" } }).then((r) => r.text())');
    const listed = await ok("network", "requests", "--filter", "/stock");
    expect(listed).toMatch(/^r\d+  200  GET  fetch  /);
    const id = listed.split(" ")[0];
    const shown = await ok("network", "get", id);
    expect(shown).toContain('Response body:\n{"left":3}');
    expect(shown).toContain("(hidden, 11 characters)");
    expect(await ok("network", "get", id, "--secrets")).toContain("Bearer hush");
    expect(JSON.stringify(await run("network", "get", "r999"))).toContain("no request r999");
    await end();
  });

  it("says where a downloaded file is, and lists it later", async () => {
    const { ok, run, end } = shell();
    await ok("open", base);
    await ok("eval", `document.body.innerHTML = '<a href="/report">Get it</a>'`);
    const { out, err } = await run("click", "text=Get it");
    const file = /report\.csv \(3 bytes\) is in (\S+)/.exec(out + err)?.[1];
    expect(readFileSync(file!, "utf8")).toBe("a,b");
    expect(await ok("downloads")).toContain(file);
    expect(JSON.stringify(await run("downloads", "d0"))).toContain("no download d0");
    await end();
    expect(existsSync(file!)).toBe(false);
  });

  it("sends --headers to that site only, through redirects, new tabs and routes", async () => {
    const { ok, end } = shell();
    await ok("network", "route", "**/faked", "--body", '{"a":1}');
    await ok("--headers", '{"Authorization":"Bearer t"}', "open", `${base}/start`);
    await ok("eval", `fetch(${JSON.stringify(`${away}/cross`)}).then((r) => r.status)`);
    expect(await ok("eval", `fetch("/faked").then((r) => r.json())`)).toBe(JSON.stringify({ a: 1 }, null, 2));
    await ok("open", `${base}/leave`);
    await ok("tab", "new", `${base}/second`);
    const tokens = Object.fromEntries(heard.map(({ url, token }) => [url, token]));
    expect(tokens).toMatchObject({ "/start": "Bearer t", "/leave": "Bearer t", "/second": "Bearer t" });
    expect(heard.filter(({ site, token }) => site === "other" && token)).toEqual([]);
    expect(tokens).toHaveProperty("/landed");
    expect(tokens).not.toHaveProperty("/faked");
    await end();
  });

  it("keeps sessions apart, and keeps logins only when asked", async () => {
    const { home, ok, end } = shell();
    await Promise.all([ok("--session", "a", "--persist", "open", `${base}/login`), ok("--session", "b", "open", base)]);
    expect(await ok("--session", "b", "cookies")).toBe("No cookies");
    expect(await ok("--session", "a", "cookies")).toBe("sid=42");
    await ok("close", "--all");
    const saved = join(home, ".z-agent-browser", "sessions", "a.json");
    expect(statSync(saved).mode & 0o777).toBe(0o600);
    expect(readdirSync(join(home, ".z-agent-browser", "sessions"))).toEqual(["a.json"]);
    await ok("--session", "a", "--persist", "open", base);
    expect(await ok("--session", "a", "cookies")).toBe("sid=42");
    await end();
  });

  it("closes and keeps its logins when a page never lets go", async () => {
    const { ok, run, background, chromeOf } = shell();
    await ok("--persist", "open", `${base}/login`);
    const [server] = await background();
    const chrome = await chromeOf(server);
    await ok("eval", "localStorage.kept = 'yes'; 1");
    await ok("eval", "setTimeout(() => { for (;;) {} }, 200); 1");
    await new Promise((resolve) => setTimeout(resolve, 600));
    const started = Date.now();
    expect(await ok("close")).toBe("✓ Browser closed");
    expect(Date.now() - started).toBeLessThan(20_000);
    await gone([server, ...chrome]);
    const again = await run("--persist", "open", base);
    expect(again).toMatchObject({ code: 0, err: expect.stringContaining("starts with the logins it saved last time") });
    expect(await ok("cookies", "get")).toContain("sid=42");
  });

  it("says what went wrong on a page", { timeout: 120_000 }, async () => {
    const { ok, run } = shell();
    expect(await run("open", `${base}/broken`)).toMatchObject({ code: 0, err: expect.stringContaining("HTTP 500") });
    await ok("eval", "console.log('first'); 1");
    await ok("open", base);
    await ok("click", "text=Buy");
    const lines = await ok("console");
    expect(lines).toContain(`On ${base}/broken:`);
    expect(lines).toContain(`On ${base}/:`);
    await ok("eval", "setTimeout(() => { throw new Error('broken till') }); 1");
    expect(await ok("errors")).toContain("broken till (");
    const several = await run("click", "button");
    expect(several.code).toBe(1);
    expect(several.err).toContain("1) <button");
    expect(several.err).toContain("2) <button");
    expect(several.err).not.toContain("\u001b");
    const loops = "document.body.innerHTML = '<button id=stuck>Stuck</button>'; document.getElementById('stuck').onclick = () => { for (;;) {} }; 1";
    for (const leave of [["open", base], ["reload"], ["open", base, "--wait-until", "domcontentloaded"]]) {
      await ok("eval", loops);
      expect(await run("click", "#stuck")).toMatchObject({ code: 1, err: expect.stringContaining("page is not answering") });
      expect(await ok(...leave)).toContain("Shop");
    }
    await ok("eval", "document.body.innerHTML = '<button id=off disabled>Off</button>'; 1");
    expect((await run("click", "#off")).err).toMatch(/^✗ "#off" is on the page but was not ready within \d+ ms: element is not enabled\.$/);
  });

  it("looks like an ordinary Chrome with --stealth, and says when a flag comes too late", async () => {
    const { ok, run, end } = shell();
    expect(await ok("start", "--stealth")).toBe("✓ Browser started (headless + stealth)");
    await ok("open", `${base}/plain`);
    expect(await ok("eval", "navigator.webdriver")).toBe("false");
    expect(heard.find(({ url }) => url === "/plain")!.agent).toMatch(/ Chrome\/\d+\.0\.0\.0 /);
    await ok("cookies", "set", "kept", "yes");
    await ok("state", "save", "auth.json");
    await ok("cookies", "clear");
    expect(await ok("state", "load", "auth.json")).toBe(`✓ State loaded\n  ${base}/plain`);
    expect(await ok("cookies")).toBe("kept=yes");
    expect(await ok("status")).toBe("✓ Browser running (headless + stealth)");
    expect((await run("--proxy", "http://127.0.0.1:1", "open", base)).err).toContain('proxy had no effect: session "default" is already open');
    await end();
  });

  it("starts one background process however many commands come at once", async () => {
    const { ok, background, end } = shell();
    await Promise.all(["a", "b", "c", "d"].map((name) => ok("--session", name, "open", base)));
    expect(await background()).toHaveLength(1);
    expect((await ok("session", "list")).split("\n")).toHaveLength(4);
    await end();
  });

  it("recovers from a killed background process, and closes Chrome when told to stop", async () => {
    const { ok, socket, background, chromeOf, watchersOf, end } = shell();
    for (const signal of ["SIGKILL", "SIGTERM"] as const) {
      await ok("open", base);
      const [server] = await background();
      const chrome = await chromeOf(server);
      const watchers = await watchersOf(server);
      expect(chrome.length).toBeGreaterThan(0);
      process.kill(server, signal);
      await gone([server, ...chrome]);
      await gone(watchers, 40_000);
      expect(existsSync(socket)).toBe(signal === "SIGKILL");
    }
    await ok("open", base);
    await end();
  });

  it("closes Chrome when its last two sessions close at once and another Chrome stays", async () => {
    const { ok, background, chromeOf, end } = shell();
    await ok("--session", "c", "--stealth", "open", base);
    const [server] = await background();
    const others = await chromeOf(server);
    await Promise.all([ok("--session", "a", "open", base), ok("--session", "b", "open", base)]);
    const shared = (await chromeOf(server)).filter((pid) => !others.includes(pid));
    expect(shared.length).toBeGreaterThan(0);
    await Promise.all([ok("--session", "a", "close"), ok("--session", "b", "close")]);
    await gone(shared);
    expect(await ok("--session", "a", "close")).toBe('○ Session "a" was not open');
    expect(await ok("--session", "c", "get", "title")).toBe("Shop");
    await end();
  });

  it("lets only one background process serve, whatever it finds and however many start", async () => {
    const { home, env, ok, socket, chromeOf, end } = shell();
    mkdirSync(join(home, "run"));
    writeFileSync(socket, "left by something else");
    symlinkSync(join(home, "run"), join(home, "same"));
    const start = (_: unknown, i: number) => spawn(process.execPath, [resolve("dist/shell/background.js")], { env: { ...env, ...(i % 2 ? { AGENT_HANDS_BROWSER_DIR: join(home, "same") } : {}) }, stdio: "ignore" });
    const started = Array.from({ length: 6 }, start);
    const serving = () => started.filter((child) => child.exitCode === null);
    await vi.waitFor(() => expect(serving()).toHaveLength(1), 10_000);
    expect(started.map((child) => child.exitCode).filter(Boolean)).toEqual([]);
    await ok("open", base);
    expect(serving()).toHaveLength(1);
    expect((await chromeOf(serving()[0].pid!)).length).toBeGreaterThan(0);
    await end();
  });

  it("sends a command that comes while the browser is stopping to a new one", async () => {
    const { ok, background, end } = shell();
    await ok("--persist", "open", `${base}/login`);
    const [server] = await background();
    process.kill(server, "SIGTERM");
    expect(await ok("--persist", "open", base)).toBe(`✓ Shop\n  ${base}/`);
    expect(await ok("cookies")).toBe("sid=42");
    expect(await background()).not.toContain(server);
    await end();
  });

  it("waits for a browser that is already stopping before it says that it is closed", async () => {
    const { run, ok, background, chromeOf, end } = shell();
    for (const [command, answer] of [[["close", "--all"], "✓ Browser closed"], [["close"], "✓ Browser closed"], [["status"], "○ Browser not running"], [["open", base], "✓ Shop"]] as const) {
      await ok("open", base);
      const [server] = await background();
      const chrome = await chromeOf(server);
      process.kill(server, "SIGSTOP");
      const asked = run(...command);
      await new Promise((resolve) => setTimeout(resolve, 500));
      process.kill(server, "SIGTERM");
      process.kill(server, "SIGCONT");
      expect(await asked).toMatchObject({ code: 0, out: expect.stringMatching(new RegExp(`${answer}|Browser running`)) });
      if (command[0] === "close") for (const pid of chrome) expect(() => process.kill(pid, 0)).toThrow();
      await gone([server, ...chrome]);
    }
    await end();
  });

  it("waits out a process that turns connections away", async () => {
    const { home, run, socket } = shell();
    mkdirSync(join(home, "run"));
    const leaving = net.createServer((connection) => connection.destroy());
    await new Promise<void>((ready) => leaving.listen(socket, ready));
    const asked = [run("close", "--all"), run("status")];
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    const gone = Date.now();
    await new Promise((resolve) => leaving.close(resolve));
    expect((await Promise.all(asked)).map(({ out }) => out)).toEqual(["✓ Browser closed", "○ Browser not running"]);
    expect(Date.now() - gone).toBeLessThan(5_000);
    rmSync(home, { recursive: true, force: true });
  });

  it("sends a close once, also when its answer is lost, and does not wait for one forever", { timeout: 90_000 }, async () => {
    const { home, run, socket } = shell();
    mkdirSync(join(home, "run"));
    const got: string[] = [];
    let drop = true;
    const peer = net.createServer((connection) => {
      connection.write(`${JSON.stringify({ hello: runningVersion() })}\n`);
      connection.on("data", (line) => {
        got.push(JSON.parse(String(line)).command.name);
        if (drop) connection.destroy();
      });
      connection.on("error", () => {});
    });
    await new Promise<void>((ready) => peer.listen(socket, ready));
    expect(await run("close", "--all")).toMatchObject({ code: 1, err: expect.stringContaining("ended before it confirmed the close") });
    expect(got).toEqual(["close"]);
    drop = false;
    const [close, status] = await Promise.all([run("close"), run("status")]);
    expect(close.err).toContain('did not finish "close" within 60 s, so it may or may not have happened');
    expect(status.code).toBe(1);
    expect(got.sort()).toEqual(["close", "close", "status"]);
    await new Promise((resolve) => peer.close(resolve));
    rmSync(home, { recursive: true, force: true });
  });

  it("gives up on a background process that never answers", async () => {
    const { home, run, socket } = shell();
    mkdirSync(join(home, "run"));
    const silent = net.createServer(() => {});
    await new Promise<void>((ready) => silent.listen(socket, ready));
    const began = Date.now();
    expect((await run("open", base)).err).toContain(`did not answer within 15 s. If this goes on, end the process that holds ${socket}`);
    expect(Date.now() - began).toBeLessThan(25_000);
    silent.close();
    await vi.waitFor(() => expect(existsSync(socket)).toBe(false));
    rmSync(home, { recursive: true, force: true });
  });

  it("names a new tab once, and says where the page is when an address does not come", async () => {
    const { run, ok, end } = shell();
    await ok("open", base);
    expect((await run("click", "a")).err).toContain("Switch to it with: tab 1");
    expect((await run("get", "title")).err).toBe("");
    for (const address of ["**/paid", "/paid"]) {
      expect((await run("wait", "--url", address, "--timeout", "300")).err).toBe(`✗ waited 300 ms for the address ${address}, which did not come. The page is at ${base}/`);
    }
    await ok("state", "save", "auth.json");
    expect(await ok("--session", "fresh", "state", "load", "auth.json")).toBe("✓ State loaded. Next: z-agent-browser open <url>");
    await end();
  });

  it("ends when it was started and only looked at", async () => {
    const { env, home, socket } = shell();
    const child = spawn(process.execPath, [resolve("dist/shell/background.js")], { env, stdio: "ignore" });
    const ended = new Promise((done) => child.on("exit", done));
    await vi.waitFor(() => expect(existsSync(socket)).toBe(true), 5_000);
    const looking = net.connect(socket);
    await new Promise((resolve) => setTimeout(resolve, 10_500));
    expect(child.exitCode).toBe(null);
    looking.destroy();
    expect(await ended).toBe(0);
    expect(existsSync(socket)).toBe(false);
    rmSync(home, { recursive: true, force: true });
  });

  it("says that a lost command may have happened, and shows no tokens in errors", async () => {
    const { run, ok, background, end } = shell();
    const failed = await run("open", "http://user:pw9@127.0.0.1:1/?token=SECRET_456#SECRET_789");
    expect(failed.err).toMatch(/ERR_/);
    expect(failed.err).toContain("http://127.0.0.1:1/?…");
    expect(failed.err).not.toMatch(/SECRET|pw9/);
    await ok("open", base);
    const lost = run("eval", "new Promise(() => {})");
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    process.kill((await background())[0], "SIGKILL");
    expect((await lost).err).toContain('"eval" may or may not have happened');
    await ok("open", base);
    await end();
  });

  it("does not talk to another version's background process, except to close it", async () => {
    const { home, run, socket } = shell();
    mkdirSync(join(home, "run"));
    const got: string[] = [];
    const old = net.createServer((client) => {
      client.write('{"hello":"0.0.1"}\n');
      client.on("error", () => {});
      client.on("data", (line) => {
        got.push(JSON.parse(String(line)).command.name);
        client.end('{"data":{"closed":true},"notes":[]}\n');
      });
    });
    await new Promise<void>((ready) => old.listen(socket, ready));
    expect((await run("open", base)).err).toBe(`✗ Sessions opened by version 0.0.1 are still running, and this is ${runningVersion()}. End them all with: z-agent-browser close --all`);
    expect((await run("close", "--all")).out).toBe("✓ Browser closed");
    expect(got).toEqual(["close"]);
    await new Promise((closed) => old.close(closed));
    rmSync(home, { recursive: true, force: true });
  });

  it("survives a reader that stops early", async () => {
    const { env, home, ok, end } = shell();
    writeFileSync(join(home, "long.html"), `<p>${"word ".repeat(100_000)}</p>`);
    await ok("open", `file://${join(home, "long.html")}`);
    const piped = spawn("/bin/sh", ["-c", `"${process.execPath}" "${main}" get text p | head -c 10; "${process.execPath}" "${main}" get count p`], { env });
    let out = "";
    let err = "";
    piped.stdout.on("data", (chunk) => { out += chunk; });
    piped.stderr.on("data", (chunk) => { err += chunk; });
    await new Promise((closed) => piped.on("close", closed));
    expect({ out: out.trim(), err }).toEqual({ out: "word word 1", err: "" });
    await end();
  });
});

describe("sessions", { timeout: 30_000 }, () => {
  it("a close ends commands that arrived before it, even the first, and one after it runs", async () => {
    const { Sessions } = await import("../src/shell/sessions.js");
    const sessions = new Sessions();
    const page = { name: "open", url: "data:text/html,<title>x</title>" };
    for (const all of [false, true]) {
      const first = sessions.run("race", {}, page).then(() => "opened", (error) => error.message);
      const second = sessions.run("race", {}, { name: "get title" }).then(() => "read", (error) => error.message);
      expect((await sessions.run("race", {}, { name: "close", all })).data.closed).toBe(true);
      expect(await first).toMatch(/was closed before this ran|closed while this one was opening/);
      expect(await second).toBe('Session "race" was closed before this ran.');
      expect((await sessions.run("race", {}, { name: "status" })).data.launched).toBe(false);
    }
    expect((await sessions.run("race", {}, page)).data.title).toBe("x");
    const slow = sessions.run("race", {}, { name: "wait", fn: "false" }).catch((error) => error.message);
    await new Promise((resolve) => setTimeout(resolve, 300));
    await sessions.run("race", {}, { name: "close" });
    expect(await slow).toMatch(/closed/);
    expect(sessions.empty).toBe(true);
  });

  it("saves logins to a new private file, not through one already there", async () => {
    const { Sessions } = await import("../src/shell/sessions.js");
    const home = mkdtempSync(join(tmpdir(), "zab-state-"));
    const sessions = new Sessions();
    writeFileSync(join(home, "victim"), "untouched", { mode: 0o644 });
    symlinkSync(join(home, "victim"), join(home, "auth.json"));
    await sessions.run("s", {}, { name: "open", url: "data:text/html,x" });
    await sessions.run("s", {}, { name: "state save", path: join(home, "auth.json") });
    expect(readFileSync(join(home, "victim"), "utf8")).toBe("untouched");
    expect(lstatSync(join(home, "auth.json")).mode & 0o170777).toBe(0o100600);
    expect(readdirSync(home).sort()).toEqual(["auth.json", "victim"]);
    await sessions.closeAll();
    rmSync(home, { recursive: true, force: true });
  });

  it("keeps cookies and says what it could not save when a page never answers", async () => {
    const { Sessions } = await import("../src/shell/sessions.js");
    const home = mkdtempSync(join(tmpdir(), "zab-state-"));
    const file = join(home, "s.json");
    const sessions = new Sessions({ stateDir: home });
    const open = { name: "open", url: "data:text/html,x" };
    const never = () => new Promise(() => {});
    writeFileSync(file, JSON.stringify({ cookies: [], origins: [{ origin: "https://a.example", localStorage: [] }] }));
    expect((await sessions.run("s", { persist: true }, open)).notes).toEqual([]);
    const { context } = (sessions as any).sessions.get("s");
    await context.addCookies([{ name: "sid", value: "42", url: "https://a.example" }]);
    context.storageState = never;
    const closed = await sessions.run("s", {}, { name: "close" });
    expect(closed).toMatchObject({ data: { closed: true }, notes: [expect.stringContaining("new localStorage was not")] });
    expect(JSON.parse(readFileSync(file, "utf8")).cookies).toMatchObject([{ name: "sid", value: "42" }]);

    await sessions.run("s", { persist: true }, open);
    Object.assign((sessions as any).sessions.get("s").context, { storageState: never, cookies: never });
    await sessions.closeAll();
    expect((await sessions.run("s", {}, open)).notes).toEqual([expect.stringContaining("were not saved when it closed")]);
    await sessions.closeAll();
    rmSync(home, { recursive: true, force: true });
  });

  it("closes itself after its idle time, and not during a command", async () => {
    const { Sessions } = await import("../src/shell/sessions.js");
    let emptied = 0;
    const sessions = new Sessions({ idleMs: 300, emptied: () => { emptied++; } });
    const run = (command: { name: string; [field: string]: unknown }) => sessions.run("idle", {}, command);
    await run({ name: "open", url: "data:text/html,<title>x</title>" });
    await run({ name: "eval", script: "new Promise((done) => setTimeout(done, 700))" });
    expect((await run({ name: "status" })).data.launched).toBe(true);
    await vi.waitFor(() => expect(sessions.empty).toBe(true), 5_000);
    expect(emptied).toBeGreaterThan(0);
    await expect(run({ name: "get title" })).rejects.toThrow("Sessions close after 30 minutes without use");
  });
});
