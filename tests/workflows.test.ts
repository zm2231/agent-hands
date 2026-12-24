import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Runs, triedIn, type TabHost } from "../src/browser/runs.js";
import { closeBrowsers, createBrowserSurface } from "../src/browser/surface.js";
import { parseWorkflow } from "../src/browser/workflow-file.js";

const SHOP = `<title>Shop</title><h1>Shop</h1><label>Email <input id="e"></label><label>Password <input type="password" id="p"></label>
<button onclick="out.textContent = 'Welcome ' + e.value">Sign in</button><button id="order" onclick="fetch('/order', { method: 'POST' }).then(() => { out.textContent = 'Ordered' })">BUTTON</button><p id="out">Signed out</p>`;

describe("workflows", { timeout: 30_000 }, () => {
  const surface = createBrowserSurface();
  const home = process.cwd();
  let base: string;
  let folder: string;
  let orders = 0;
  let visits = 0;
  let button = "Place order";
  const server = createServer((request, response) => {
    if (request.method === "POST") orders++;
    else if (request.url === "/") visits++;
    response.setHeader("content-type", "text/html").end(SHOP.replace("BUTTON", button));
  });
  const batch = async (args: Record<string, unknown>) => {
    const result = await surface.handle("browser_batch", args, {} as never);
    return { failed: result.isError, text: (result.content[0] as { text: string }).text };
  };
  const ok = async (args: Record<string, unknown>) => {
    const { failed, text } = await batch(args);
    expect(failed, text).toBe(false);
    return text;
  };
  const runOf = (text: string) => /^run: (\S+)/m.exec(text)![1];
  const file = (name: string) => join(folder, ".agent-hands", "workflows", `${name}.json`);
  const write = (name: string, value: object) => {
    mkdirSync(join(folder, ".agent-hands", "workflows"), { recursive: true });
    writeFileSync(file(name), JSON.stringify({ name, ...value }));
  };
  const order = (name = "Place order") => [
    { action: "open", url: `${base}/` },
    { action: "type", label: "Email", text: "%{email}" },
    { action: "click", role: "button", name: "Sign in" },
    { action: "text", selector: "#out", as: "greeting" },
    { action: "click", role: "button", name, submits: true },
    { action: "wait", text: "Ordered" },
  ];

  beforeAll(async () => {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  beforeEach(() => {
    folder = realpathSync(mkdtempSync(join(tmpdir(), "ah-workflows-")));
    process.chdir(folder);
    orders = 0;
    button = "Place order";
  });
  afterEach(() => {
    process.chdir(home);
    rmSync(folder, { recursive: true, force: true });
  });
  afterAll(async () => {
    await closeBrowsers();
    server.closeAllConnections();
    server.close();
  });

  it("runs a script as a step, asks before one that may submit, and saves its path relative to the workflow", async () => {
    writeFileSync(join(folder, "order.mjs"), "await page.locator('#order').click(); await page.getByText('Ordered').waitFor(); console.log(process.argv[2]);");
    const steps = [{ action: "open", url: `${base}/` }, { action: "script", file: "order.mjs", args: ["%{email}"], as: "who" }, { action: "type", label: "Email", text: "%{who}" }];
    expect(await ok({ browser: "scripts", save_as: "scripted", inputs: { email: "a@b.c" }, steps })).toContain("state: done, 3 steps");
    expect(orders).toBe(1);
    expect(JSON.parse(readFileSync(file("scripted"), "utf8")).steps[1].file).toBe("../../order.mjs");
    const paused = await ok({ browser: "scripts", workflow: "scripted", inputs: { email: "d@e.f" } });
    expect(paused).toContain("script order.mjs");
    expect(orders).toBe(1);
    expect(await ok({ run: runOf(paused), continue: true, allow_submits: true })).toContain("state: done");
    expect(orders).toBe(2);
  });

  it("finds the picture to compare with next to the workflow, named by a step or an input, and checks a given limit", async () => {
    const shot = await ok({ browser: "looks", steps: [{ action: "open", url: `${base}/` }, { action: "screenshot" }] });
    mkdirSync(join(folder, ".agent-hands", "workflows"), { recursive: true });
    copyFileSync(shot.match(/"file":"([^"]+)"/)![1], join(folder, ".agent-hands", "workflows", "before.png"));
    const steps = (compare: string) => [{ action: "open", url: `${base}/` }, { action: "screenshot", compare, max_changed: "%{most}" }];
    for (const [name, compare] of [["fixed", "before.png"], ["given", "%{picture}"]]) {
      writeFileSync(file(name), JSON.stringify({ name, inputs: [{ name: "picture", default: "before.png" }, { name: "most", default: "0" }], steps: steps(compare) }));
      expect(await ok({ browser: "looks", workflow: name })).toContain('"changed_percent":0');
    }
    expect((await surface.handle("browser_batch", { browser: "looks", workflow: "given", inputs: { most: "101" } }, {} as never)).content[0]).toMatchObject({ text: expect.stringContaining("0 to 100") });
  });

  it("runs a script in the named browser's open page, and ends it when the run is stopped", async () => {
    writeFileSync(join(folder, "long.mjs"), "import { writeFileSync } from 'node:fs'; writeFileSync('pid', String(process.pid)); await new Promise(resolve => setTimeout(resolve, 60_000));");
    writeFileSync(join(folder, "title.mjs"), "await page.evaluate(() => { document.title += '!'; });");
    await surface.handle("browser", { action: "open", browser: "scripts", url: `${base}/` }, {} as never);
    await ok({ browser: "scripts", workflow: "title.mjs" });
    expect(await ok({ browser: "scripts", workflow: "title.mjs" })).toContain('"title":"Shop!!"');
    const cancel = new AbortController();
    const going = surface.handle("browser_batch", { browser: "scripts", workflow: "long.mjs" }, { signal: cancel.signal } as never);
    await vi.waitFor(() => expect(existsSync(join(folder, "pid"))).toBe(true), { timeout: 10_000 });
    const pid = Number(readFileSync(join(folder, "pid"), "utf8"));
    cancel.abort();
    expect(((await going).content[0] as { text: string }).text).toContain("ref_id: scripts/");
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), { timeout: 8_000 });
  });

  it("saves steps that worked, without the values, and runs them again on other values", async () => {
    const saved = await ok({ browser: "qa", save_as: "sign-in", description: "Signs in", inputs: { email: "a@b.c", password: "hunter22" }, secret: ["password"], steps: [
      { action: "open", url: `${base}/` },
      { action: "type", label: "Email", text: "%{email}" },
      { action: "type", label: "Password", text: "%{password}" },
      { action: "evaluate", expression: "document.querySelector('#p').value", as: "seen" },
      { action: "click", role: "button", name: "Sign in" },
      { action: "text", selector: "#out" },
    ] });
    expect(saved).toContain("Welcome a@b.c");
    expect(saved).toContain("%{password}");
    expect(saved).not.toContain("hunter22");
    expect(saved).toContain(`saved as ${file("sign-in")}`);
    const text = readFileSync(file("sign-in"), "utf8");
    expect(text).not.toMatch(/hunter22|a@b\.c/);
    expect(JSON.parse(text)).toMatchObject({ name: "sign-in", inputs: ["email", { name: "password", secret: true }] });

    const listed = await surface.handle("browser", { action: "workflows" }, {} as never);
    expect(JSON.parse((listed.content[0] as { text: string }).text).workflows).toEqual([{ name: "sign-in", description: "Signs in", inputs: ["email", "password (secret)"], steps: 6 }]);
    expect(await ok({ workflow: "sign-in", browser: "qa", inputs: { email: "x@y.z", password: "other" } })).toContain("Welcome x@y.z");
    expect((await batch({ workflow: "sign-in", browser: "qa", inputs: { email: "x@y.z" } })).text).toContain("needs password");
    expect((await batch({ workflow: "sign-out", browser: "qa" })).text).toContain("Saved here: sign-in");
    expect((await batch({ browser: "qa", save_as: "sign-in", steps: [{ action: "open", url: base }] })).text).toContain("already exists");
    expect((await batch({ browser: "qa", save_as: "refs", steps: [{ action: "open", url: base }, { action: "click", ref: "e4" }] })).text).toContain("Step 2 uses a page ref");
  });

  it("does not save steps that failed", async () => {
    const { failed, text } = await batch({ browser: "qa", save_as: "broken", steps: [{ action: "open", url: `${base}/` }, { action: "wait", text: "Never", timeout_ms: 100 }] });
    expect(failed).toBe(true);
    expect(text).toContain("failed at step 2 (wait)");
    expect(existsSync(file("broken"))).toBe(false);
  });

  it("stops after a chosen step, then pauses before a step that submits until it is allowed", async () => {
    write("order", { inputs: ["email"], steps: order() });
    const first = await ok({ workflow: "order", browser: "qa", inputs: { email: "a" }, until: "greeting" });
    expect(first).toContain("paused after step 4, as asked");
    const run = runOf(first);
    const second = await ok({ run, continue: true });
    expect(second).toContain("before step 5 (click button \"Place order\"), which submits");
    expect(orders).toBe(0);
    expect(await ok({ run, continue: true, allow_submits: true })).toMatch(/state: done, 6 steps/);
    expect(orders).toBe(1);
    expect((await batch({ run, continue: true })).text).toContain("is done");
  });

  it("stops at a renamed button, shows the page, and goes on from there once the file is fixed", async () => {
    write("order", { inputs: ["email"], steps: order("Buy") });
    const { failed, text } = await batch({ workflow: "order", browser: "qa", inputs: { email: "a" }, allow_submits: true });
    expect(failed).toBe(true);
    expect(text).toContain("failed at step 5");
    expect(text).toMatch(/step 5: the page now[^]*button "Place order"/);
    expect(text).toContain("with from 5 to do it again");
    const run = runOf(text);
    write("order", { inputs: ["email"], steps: order() });
    expect((await batch({ run, continue: true })).text).toContain("may have gone through");
    expect(orders).toBe(0);
    const done = await ok({ run, from: 5 });
    expect(done).toMatch(/state: done/);
    expect(done).not.toContain("step 1:");
    expect(orders).toBe(1);
  });

  it("does not submit again when it goes on after a submit whose outcome never showed", async () => {
    write("order", { inputs: ["email"], steps: [...order().slice(0, 5), { action: "wait", text: "Thanks", timeout_ms: 200 }, { action: "text", selector: "#out" }] });
    const { text } = await batch({ workflow: "order", browser: "qa", inputs: { email: "a" }, allow_submits: true });
    expect(text).toContain("failed at step 6");
    const run = runOf(text);
    expect((await batch({ run, continue: true })).text).toContain("failed at step 6");
    expect(await ok({ run, from: 7 })).toContain("Ordered");
    expect(orders).toBe(1);
  });

  it("runs once for each case, with numbers filled in, and keeps a failed case open", async () => {
    write("sizes", { inputs: ["width", { name: "text", default: "Shop" }], steps: [
      { action: "open", url: `${base}/` },
      { action: "resize", width: "%{width}", height: 700 },
      { action: "evaluate", expression: "String(innerWidth)", as: "seen" },
      { action: "wait", text: "%{text}", timeout_ms: 200 },
    ] });
    const { failed, text } = await batch({ workflow: "sizes", browser: "sizes", cases: [{ width: 390 }, { width: "wide" }, { width: 800, text: "Nope" }, { width: 1280 }] });
    expect(failed).toBe(true);
    expect(text).toContain("state: 2 of 4 cases done");
    expect(text).toContain('case 1 {"width":390}: done {"seen":"390"}');
    expect(text).toMatch(/case 2 .*width must be a whole number, not "wide"/);
    const [, run, tab] = /case 3 .*"run":"(run-\w+)".*Its tab is open: (\S+)/.exec(text)!;
    expect(text).toContain('case 4 {"width":1280}: done {"seen":"1280"}');
    const listed = await surface.handle("browser", { action: "tabs", browser: "sizes" }, {} as never);
    const open = (listed.content[0] as { text: string }).text;
    expect(open).toContain(tab);
    expect((await batch({ run })).text).toContain("failed at step 4");
  });

  it("submits once however the run is rewound, until that very step is named", async () => {
    write("order", { inputs: ["email"], steps: [...order().slice(0, 5), { action: "wait", text: "Thanks", timeout_ms: 200 }] });
    const { text } = await batch({ workflow: "order", browser: "qa", inputs: { email: "a" }, allow_submits: true });
    const run = runOf(text);
    const rewound = await ok({ run, from: 2, allow_submits: true });
    expect(rewound).toMatch(/paused before step 5 .*already tried/);
    expect(orders).toBe(1);
    expect((await batch({ run, continue: true, allow_submits: true })).text).toContain("already tried");
    write("order", { inputs: ["email"], steps: [order()[0], { action: "wait", ms: 1 }, ...order().slice(1, 4), { action: "click", role: "button", name: "Place" }] });
    expect((await batch({ run, from: 2, allow_submits: true })).text).toContain("going back to step 2 could submit twice");
    expect(orders).toBe(1);
    expect(await ok({ run, from: 6 })).toContain("state: done");
    await vi.waitFor(() => expect(orders).toBe(2));
  });

  it("pauses before it opens a page when opening it submits", async () => {
    const before = visits;
    const text = await ok({ browser: "qa", steps: [{ action: "open", url: `${base}/`, submits: true }, { action: "text", selector: "h1" }] });
    expect(text).toContain("paused before step 1 (open), which submits");
    expect(visits).toBe(before);
    expect(await ok({ run: runOf(text), continue: true, allow_submits: true })).toContain("Shop");
    expect(visits).toBe(before + 1);
  });

  it("keeps a secret out of a result too long to show whole", async () => {
    const text = await ok({ browser: "qa", inputs: { password: "hunter22" }, secret: ["password"], steps: [
      { action: "open", url: `${base}/` },
      { action: "evaluate", expression: "'x'.repeat(40000) + %{password}", as: "long" },
      { action: "evaluate", expression: "%{long}.length", as: "size" },
    ] });
    expect(text).toContain('"40008"');
    const [, handle] = /"handle":"([\w-]+)"|"result_handle":"([\w-]+)"/.exec(text)!.filter(Boolean);
    const [, offset] = /"(?:next_)?offset":(\d+)/.exec(text)!;
    const rest = await surface.handle("browser", { action: "read_result", handle, offset: Number(offset) }, {} as never);
    expect((rest.content[0] as { text: string }).text).toContain("%{password}");
  });

  it("changes nothing when it refuses to go on", async () => {
    write("order", { inputs: ["email"], steps: order() });
    const run = runOf(await ok({ workflow: "order", browser: "qa", inputs: { email: "a" }, until: "3" }));
    write("order", { inputs: ["email"], steps: [order()[0], { action: "wait", ms: 1 }, ...order().slice(1)] });
    expect((await batch({ run, from: 4, until: "99" })).text).toContain("until is the number of a step");
    expect((await batch({ run, continue: true })).text).toContain("have changed in the file");
  });

  it("explains a call or a file it cannot use", async () => {
    write("bad", { steps: [], extra: 1 });
    write("late", { steps: [{ action: "open", url: base }, { action: "type", label: "Email", text: "%{email}" }] });
    for (const [args, why] of [
      [{ browser: "qa" }, "Missing required argument: steps"],
      [{ workflow: "bad", browser: "qa" }, "unknown extra"],
      [{ workflow: "late", browser: "qa" }, 'no earlier step has "as": "email"'],
      [{ workflow: "late", browser: "qa", inputs: { email: "a" } }, "has no input email"],
      [{ run: "run-0" }, "There is no run"],
      [{ continue: true, workflow: "late" }, "give the run"],
      [{ workflow: "late", browser: "qa", until: "9", inputs: {} }, 'no earlier step'],
      [{ browser: "qa", cases: [], steps: [{ action: "open", url: base }] }, "cases must hold 1 to 50"],
    ] as const) expect((await batch(args)).text).toContain(why);
  });

  it("answers while a long run goes on, and stops it when asked", async () => {
    let finish = () => {};
    const began: string[] = [];
    const host: TabHost = {
      checkerFor: () => ({ action, ...fields }) => ({ action: String(action), fields }),
      hold: (_, work) => work("qa/t1", async (action, fields) => {
        began.push(String(fields.url ?? action));
        if (action === "wait") await new Promise<void>((resolve) => { finish = resolve; });
        return { ref_id: "qa/t1", result: action };
      }),
      close: async () => {},
    };
    const runs = new Runs(host, {}, { answerMs: 50 });
    const workflow = parseWorkflow({ name: "long", steps: [{ action: "open", url: "a" }, { action: "wait", ms: 1 }, { action: "text" }] }, "test");
    const first = await runs.wait(runs.begin({ workflow, given: {}, browser: "qa", allowSubmits: false }));
    expect(first.text).toContain("running step 2 of 3");
    expect(first.text).toContain("--- step 1: open");
    const run = runs.find(runOf(first.text));
    run.stop();
    finish();
    const stopped = await runs.wait(run);
    expect(stopped.text).toContain("paused before step 3");
    expect(stopped.text).not.toContain("--- step 1");
    expect(began).toEqual(["a", "wait"]);
    run.continue({});
    expect((await runs.wait(run)).text).toContain("state: done");
  });
});

describe("which steps of an edited file count as tried", () => {
  const step = (action: string, on: string, submits?: true) => ({ action, fields: { selector: on }, ...(submits ? { submits } : {}) });
  const [a, b, c, end] = [step("click", "#a"), step("click", "#b", true), step("click", "#c"), step("wait", "#end")];
  const { submits: _, ...unmarked } = b;

  it.each([
    ["nothing changed", [a, b, end], [1], false],
    ["only the marker is gone", [a, unmarked, end], [1], false],
    ["a later step changed", [a, b, c], [1], false],
    ["it was renamed", [a, c, end], [0, 1], true],
    ["it became the same as an earlier step", [a, a, end], [0, 1], true],
    ["a step was added before it", [a, c, b, end], [0, 1, 2], true],
    ["it was removed", [a, end], [0], true],
  ])("%s", (_name, steps, tried, unsure) => {
    const found = triedIn(steps, [a, b, end], new Set([1]));
    expect({ tried: [...found.tried], unsure: found.unsure }).toEqual({ tried, unsure });
  });
});
