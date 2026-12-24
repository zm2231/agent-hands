import { Chrome, Tabs } from "@zmerchant/browser-tabs";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fillStep } from "../src/browser/batch.js";
import { renderSteps } from "../src/browser/batch.js";
import { connectDebugPort } from "../src/browser/cdp/debug-port.js";
import type { Channel, HostMessage } from "../src/browser/cdp/extension.js";
import { closeBrowserConnection, closeBrowsers, createBrowserSurface, ensureUserChrome } from "../src/browser/surface.js";
import { connectBrowser } from "./browser-client.js";
import { startExtensionChrome } from "./extension-chrome.js";

const surface = createBrowserSurface();
type Context = Parameters<typeof surface.handle>[2];
const direct = async (args: Record<string, unknown>, signal?: AbortSignal) => {
  const result = await surface.handle("browser_batch", args, { signal } as Context);
  return { text: (result.content[0] as { text: string }).text, failed: result.isError };
};

describe("batch rules, checked before any step runs", () => {
  const open = { action: "open", url: "http://localhost/" };
  it.each([
    [{ browser: "qa", steps: [] }, "1 to 20 actions (got 0)"],
    [{ browser: "qa", steps: [open, ...Array(20).fill({ action: "text" })] }, "1 to 20 actions (got 21)"],
    [{ browser: "qa", steps: ["open"] }, "Step 1 must be an object"],
    [{ browser: "qa", steps: [{ action: "text" }] }, "Step 1: start with open and a url"],
    [{ browser: "qa", steps: [open, open] }, "Step 2: a batch stays in one tab"],
    [{ ref_id: "qa/t1", steps: [open] }, "Step 1: a batch stays in one tab"],
    [{ browser: "qa", ref_id: "qa/t1", steps: [open] }, "not both"],
    [{ browser: "qa", steps: [open, { action: "text", ref_id: "qa/t2" }] }, "Step 2: give ref_id or browser once"],
    [{ browser: "qa", steps: [open, { action: "stop" }] }, "Step 2: stop works only as its own browser call"],
    [{ browser: "qa", steps: [open, { action: "click", id: 4 }] }, 'Step 2: Unknown argument(s): id. Elements are named by ref now, such as "ref":"e12"'],
    [{ browser: "qa", steps: [open, { action: "wait", ms: "100" }] }, 'Step 2: Argument "ms" must be an integer'],
    [{ steps: [open, { action: "tabs" }] }, "Step 2: tabs works only as its own browser call"],
    [{ browser: "qa", steps: [open, { action: "type", text: "%{total}" }, { action: "text", as: "total" }] }, 'Step 2: no earlier step has "as": "total"'],
    [{ browser: "qa", steps: [open, { action: "click", selector: "a", as: "x" }] }, "Step 2: as works with"],
    [{ browser: "qa", steps: [open, { action: "text", as: "x" }, { action: "html", as: "x" }] }, 'Step 3: "x" is already'],
    [{ ref_id: "ABCDEF12", steps: [{ action: "evaluate", expression: "1", as: "x" }, { action: "raw", method: "Page.navigate", params: { url: "%{x}" } }] }, "Step 2: %{name} is not filled in inside params"],
  ])("refuses %j", async (args, reason) => {
    const { text, failed } = await direct(args);
    expect(text).toContain(reason);
    expect(failed).toBe(true);
  });
});

describe("filling in earlier results", () => {
  const values = new Map([["x", 'a"; globalThis.hacked = 1; "\n`${1}`\\ é😀']]);

  it("puts the value back whole in an expression, and as it is elsewhere", () => {
    const { expression, text } = fillStep({ expression: "%{x} + '!'", text: "say %{x}" }, values) as Record<string, string>;
    expect((0, eval)(expression)).toBe(`${values.get("x")}!`);
    expect(text).toBe(`say ${values.get("x")}`);
  });

  it.each(['"%{x}"', "'%{x}'", "`%{x}`", '"a %{x} b"', "/* %{x} */ 1", "// %{x}\n1", "/%{x}/"])("never runs the value as code in %s", (expression) => {
    try { (0, eval)((fillStep({ expression }, values) as { expression: string }).expression); } catch {}
    expect((globalThis as { hacked?: number }).hacked).toBeUndefined();
  });
});

describe("in the user's Chrome", { timeout: 30_000 }, () => {
  const PAGE = "data:text/html,<title>Work</title><p>Ready</p>";
  let chrome: Awaited<ReturnType<typeof startExtensionChrome>>;
  let ref: string;
  let during: (message: HostMessage) => Promise<void> | void = () => {};
  const sent: string[] = [];
  const single = async (args: Record<string, unknown>, signal?: AbortSignal) => surface.handle("browser", args, { signal } as Context);
  const evaluate = (expression: string) => ({ action: "evaluate", expression });
  const openThenEvaluate = [{ action: "open", url: PAGE }, evaluate("1")];
  const connect = async (signal: AbortSignal): Promise<Channel> => {
    const channel = await connectDebugPort(chrome.debugUrl, signal);
    let tell: (message: HostMessage) => void = () => {};
    return {
      ...channel,
      listen: (onMessage, onClose) => { tell = onMessage; channel.listen(onMessage, onClose); },
      send: (message) => void (async () => {
        sent.push(String(message.op ?? message.method));
        try {
          await during(message);
          channel.send(message);
        } catch (error) {
          tell({ id: message.id, ok: false, error: { message: (error as Error).message } });
        }
      })(),
    };
  };
  const holding = (op: string) => {
    let release = () => {};
    const held = new Promise<void>((resolve) => { release = resolve; });
    during = (message) => message.op === op ? held : undefined;
    return release;
  };
  const openTab = async () => {
    const result = await direct({ steps: [{ action: "open", url: PAGE }] });
    return /^ref_id: (\S+)/.exec(result.text)![1];
  };

  beforeAll(async () => { chrome = await startExtensionChrome("about:blank"); }, 30_000);
  beforeEach(async () => {
    during = () => {};
    await ensureUserChrome(connect);
    ref = await openTab();
    sent.length = 0;
  });
  afterEach(closeBrowserConnection);
  afterAll(() => chrome?.stop());

  it("holds the tab for every step, then lets a waiting call in", async () => {
    const say = (word: string) => evaluate(`new Promise((done) => setTimeout(() => { (window.order ??= []).push("${word}"); done("did ${word}"); }, 50))`);
    const batch = direct({ ref_id: ref, steps: [say("one"), say("two")] });
    await new Promise((resolve) => setTimeout(resolve, 10));
    const other = single({ ...say("three"), ref_id: ref });
    expect(await batch).toEqual({ failed: false, text: `ref_id: ${ref}\nresult: 2 of 2 steps done\n--- step 1: evaluate\n{"value":"did one"}\n--- step 2: evaluate\n{"value":"did two"}` });
    await other;
    expect((await direct({ ref_id: ref, steps: [evaluate("window.order.join()")] })).text).toContain('"one,two,three"');
  });

  it("opens a new tab as its first step", async () => {
    const { text, failed } = await direct({ steps: [{ action: "open", url: PAGE }, { action: "open" }] });
    expect(failed, text).toBe(false);
    expect(text).toMatch(/^ref_id: \d+\nresult: 2 of 2 steps done\n--- step 1: open\n.*"result":"Opened data:/);
    expect(text).toContain("Ready");
  });

  const timedOutOpen = "result: 0 of 2 steps done; out of time during step 1 (open), and a new tab may still be open; 1 not run";

  it("creates no tab once time has run out", async () => {
    await closeBrowserConnection();
    let release = () => {};
    const starting = ensureUserChrome(async (signal) => {
      await new Promise<void>((resolve) => { release = resolve; });
      return connect(signal);
    });
    expect(await direct({ steps: openThenEvaluate }, AbortSignal.timeout(50))).toEqual({ text: timedOutOpen, failed: true });
    release();
    await starting;
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(sent).not.toContain("createTarget");
  });

  it("closes a tab that arrives after time has run out", async () => {
    const release = holding("createTarget");
    expect(await direct({ steps: openThenEvaluate }, AbortSignal.timeout(50))).toEqual({ text: timedOutOpen, failed: true });
    release();
    await vi.waitFor(() => expect(sent).toContain("closeTab"), 5_000);
    expect(sent).not.toContain("Page.navigate");
  });

  it("says that opening the tab failed and nothing else ran", async () => {
    during = ({ op }) => { if (op === "createTarget") throw new Error("Chrome refused"); };
    const { text, failed } = await direct({ steps: openThenEvaluate });
    expect(failed).toBe(true);
    expect(text).toMatch(/^result: 0 of 2 steps done; failed: step 1 \(open\); 1 not run\n--- step 1: open FAILED\n.*Chrome refused/);
  });

  it("runs neither a batch nor a single action whose time ran out in the tab's queue", async () => {
    const count = evaluate("window.runs = (window.runs ?? 0) + 1");
    const first = direct({ ref_id: ref, steps: [evaluate("new Promise((done) => setTimeout(done, 400))")] });
    await new Promise((resolve) => setTimeout(resolve, 50));
    const late = single({ ...count, ref_id: ref }, AbortSignal.timeout(50));
    expect((await direct({ ref_id: ref, steps: [count, count] }, AbortSignal.timeout(50))).text)
      .toBe(`ref_id: ${ref}\nresult: 0 of 2 steps done; out of time waiting for other calls in this tab; 2 not run`);
    await Promise.all([first, late]);
    expect((await direct({ ref_id: ref, steps: [evaluate("String(window.runs)")] })).text).toContain('"undefined"');
  });

  it.each([["the tab", true], ["every tab", false]])("runs no later step after stop on %s, says what was left, and leaves the tab open", async (_, one) => {
    const say = (word: string) => `(window.order ??= []).push("${word}")`;
    const batch = direct({ ref_id: ref, steps: [evaluate(say("zero")), evaluate("new Promise(() => {})"), evaluate(say("two"))] });
    await new Promise((resolve) => setTimeout(resolve, 300));
    await single({ action: "stop", ...(one ? { ref_id: ref } : {}) });
    const { text, failed } = await batch;
    expect(failed).toBe(true);
    expect(text).toContain("result: 1 of 3 steps done; failed: step 2 (evaluate); 1 not run\n");
    await ensureUserChrome(connect);
    expect((await direct({ ref_id: ref, steps: [evaluate("window.order.join()")] })).text).toContain('"zero"');
  });

  it("does not act on a tab that was let go while it was still being claimed", async () => {
    await single({ action: "stop", ref_id: ref });
    const release = holding("attach");
    const click = single({ ...evaluate("window.late = 1"), ref_id: ref });
    const queued = single({ ...evaluate("window.late = 2"), ref_id: ref });
    await vi.waitFor(() => expect(sent).toContain("attach"));
    await single({ action: "stop", ref_id: ref });
    release();
    for (const result of await Promise.all([click, queued])) {
      expect(result.isError).toBe(true);
      expect((result.content[0] as { text: string }).text).toContain("let go before this ran");
    }
    await vi.waitFor(() => expect(sent.at(-1)).toBe("detach"));
    during = () => {};
    expect((await direct({ ref_id: ref, steps: [evaluate("String(window.late)")] })).text).toContain('"undefined"');
  });

  it("names the new tab when its page opened but could not be read", async () => {
    let navigated = false;
    during = ({ method, params }) => {
      navigated ||= method === "Page.navigate";
      if (navigated && /ariaSnapshot|incrementalAriaSnapshot/i.test(JSON.stringify(params ?? {}))) throw new Error("read refused");
    };
    const result = await single({ action: "open", url: PAGE });
    const { text } = result.content[0] as { text: string };
    expect(result.isError, text).toBe(true);
    const open = /The page is open as ref_id (\d+)\./.exec(text)![1];
    during = () => {};
    expect((await direct({ ref_id: open, steps: [evaluate("document.title")] })).text).toContain("Work");
  });

  it("closes a new tab it could not attach to", async () => {
    during = ({ op }) => { if (op === "attach") throw new Error("attach refused"); };
    const { text, failed } = await direct({ steps: [{ action: "open", url: PAGE }] });
    expect(failed).toBe(true);
    expect(text).toContain("attach refused");
    await vi.waitFor(() => expect(sent).toContain("closeTab"));
  });

  it("refuses a ref from before the tab was let go", async () => {
    await single({ action: "open", ref_id: ref });
    await single({ action: "stop", ref_id: ref });
    const { text, failed } = await direct({ ref_id: ref, steps: [{ action: "click", ref: "e2" }] });
    expect(failed).toBe(true);
    expect(text).toMatch(/e2/);
  });
});

describe("the size of an answer", () => {
  it("counts the page's address and title, and refuses an endless ref_id", async () => {
    const steps = Array.from({ length: 20 }, () => ({ action: "text", fields: {} }));
    const runs = steps.map(({ action }) => ({ action, failed: false, result: {
      text: "é\"".repeat(9_000), truncated: true, omitted_chars: 1, next_offset: 18_000, result_handle: "00000000-0000-0000-0000-000000000000",
      url: `https://example.com/${"é".repeat(1_000)}`, title: "é".repeat(250),
    } }));
    expect(Buffer.byteLength(await renderSteps("qa/t1", steps, runs, false, true))).toBeLessThanOrEqual(38_000);
    const refused = await direct({ ref_id: `qa/${"x".repeat(100_000)}`, steps: [{ action: "text" }] });
    expect(refused).toEqual({ text: "That ref_id is too long to be one from tabs or open.", failed: true });
  });

  it("keeps every result readable when several are the first to be stored", async () => {
    vi.resetModules();
    vi.stubEnv("XDG_RUNTIME_DIR", "");
    try {
      const { storeText, readStored } = await import("../src/browser/artifacts.js");
      const texts = ["a", "b", "c", "d"].map((letter) => letter.repeat(5_000));
      const stored = await Promise.all(texts.map((text) => storeText(text, 100)));
      expect(await Promise.all(stored.map(({ handle }) => readStored(handle!)))).toEqual(texts);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("in a headless browser", { timeout: 60_000 }, () => {
  const home = mkdtempSync(join(tmpdir(), "batch-home-"));
  let server: http.Server;
  let base: string;
  let client: Awaited<ReturnType<typeof connectBrowser>>;

  beforeAll(async () => {
    server = http.createServer((_, response) => {
      response.setHeader("content-type", "text/html");
      response.end(`<title>Shop</title><input id="name"><button onclick="setTimeout(() => out.textContent = 'Bought ' + document.getElementById('name').value, 300)">Buy</button><p id="out"></p><p id="big">${"word ".repeat(20_000)}</p>`);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    client = await connectBrowser(home);
  }, 60_000);

  afterAll(async () => {
    await client.close();
    await closeBrowsers();
    server.closeAllConnections();
    server.close();
    rmSync(home, { recursive: true, force: true });
  });

  it("opens, types, clicks, waits, passes results on and takes a screenshot in one call", async () => {
    const text = await client.batch({ browser: "whole", steps: [
      { action: "open", url: base },
      { action: "evaluate", expression: "document.title", as: "title" },
      { action: "type", selector: "#name", text: "%{title} \"mug\"" },
      { action: "click", selector: "button" },
      { action: "wait", text: "Bought" },
      { action: "text", selector: "#out", as: "out" },
      { action: "evaluate", expression: "%{out}.toUpperCase()" },
      { action: "screenshot", as: "shot" },
    ] });
    expect(text).toMatch(/^ref_id: whole\/t\w+\nresult: 8 of 8 steps done\n/);
    expect(text).toContain('"value":"BOUGHT SHOP \\"MUG\\""');
    expect(existsSync(text.match(/"file":"([^"]+)"/)![1])).toBe(true);
  });

  it("compares screenshots taken in one batch, and fails when too much changed", async () => {
    const red = "document.body.insertAdjacentHTML('beforeend', '<div style=\"position:fixed;left:200px;top:300px;width:100px;height:50px;background:red\"></div>')";
    const same = await client.batch({ browser: "compare", steps: [{ action: "open", url: base }, { action: "screenshot", as: "before" }, { action: "screenshot", compare: "%{before}", max_changed: 0 }] });
    expect(same).toContain('"changed_percent":0,"areas":[]');
    const steps = [{ action: "open", url: base }, { action: "screenshot", as: "before" }, { action: "evaluate", expression: red }];
    const changed = await client.batch({ browser: "compare", steps: [...steps, { action: "screenshot", compare: "%{before}" }] });
    expect(changed).toContain('"areas":[{"x":200,"y":300,"width":100,"height":50}]');
    expect(existsSync(changed.match(/"marked_file":"([^"]+)"/)![1])).toBe(true);
    const failed = await client.failBatch({ browser: "compare", steps: [...steps, { action: "screenshot", compare: "%{before}", max_changed: 0.1 }] });
    expect(failed).toMatch(/% of the picture changed, more than 0\.1%\. The largest of 1 changed areas is 100x50 at 200,300\. Marked picture: \//);
    expect(await client.failBatch({ browser: "compare", steps: [{ action: "open", url: base }, { action: "screenshot", max_changed: 1 }] })).toContain("max_changed goes with compare");
  });

  it("stops at the first failure and says what ran, or carries on when asked", async () => {
    const steps = [
      { action: "open", url: base },
      { action: "evaluate", expression: "missing()", as: "x" },
      { action: "evaluate", expression: "%{x}" },
      { action: "evaluate", expression: "1 + 1" },
    ];
    const stopped = await client.failBatch({ browser: "stops", steps });
    expect(stopped).toMatch(/result: 1 of 4 steps done; failed: step 2 \(evaluate\); 2 not run\n/);
    expect(stopped).toContain("--- step 2: evaluate FAILED\n");
    expect(stopped).not.toContain("--- step 3");
    const carried = await client.failBatch({ browser: "stops", steps, continue_on_error: true });
    expect(carried).toMatch(/result: 2 of 4 steps done; failed: step 2 \(evaluate\), 3 \(evaluate\)\n/);
    expect(carried).toContain('The step that sets "x" failed');
    expect(carried).toContain('{"value":"2"}');
  });

  it("counts a step a dialog blocked as failed", async () => {
    const steps = [{ action: "open", url: base }, { action: "evaluate", expression: "setTimeout(() => alert('Stop'), 400)" }, { action: "wait", expression: "false" }, { action: "screenshot" }, { action: "dialog", accept: true }];
    const stopped = await client.failBatch({ browser: "asks", steps });
    expect(stopped).toContain("result: 2 of 5 steps done; failed: step 3 (wait); 2 not run");
    const carried = await client.failBatch({ browser: "asks", steps, continue_on_error: true });
    expect(carried).toContain("result: 3 of 5 steps done; failed: step 3 (wait), 4 (screenshot)\n");
    expect(carried).toContain("no screenshot was taken");
  });

  it("runs no further step once the caller cancels, in a step or in the queue", async () => {
    const ref_id = (await client.batch({ browser: "cancels", steps: [{ action: "open", url: base }] })).match(/^ref_id: (\S+)/)![1];
    const cancelled = (steps: unknown[]) => {
      const controller = new AbortController();
      const call = client.raw.callTool({ name: "browser_batch", arguments: { ref_id, steps } }, undefined, { signal: controller.signal }).then(() => "answered", () => "cancelled");
      return { controller, call };
    };
    const running = cancelled([{ action: "evaluate", expression: "window.began = 1" }, { action: "wait", ms: 1_000 }, { action: "evaluate", expression: "window.after = 1" }]);
    const waiting = cancelled([{ action: "evaluate", expression: "window.queued = 1" }]);
    await new Promise((resolve) => setTimeout(resolve, 400));
    running.controller.abort();
    waiting.controller.abort();
    expect(await Promise.all([running.call, waiting.call])).toEqual(["cancelled", "cancelled"]);
    const state = await client.ok({ action: "evaluate", ref_id, expression: "[window.began, window.after, window.queued]" });
    expect(JSON.parse(state).value.replace(/\s/g, "")).toBe("[1,null,null]");
  });

  it("keeps long answers within the limit, whole through read_result, and passes them on whole", async () => {
    const text = await client.batch({ browser: "long", steps: [
      { action: "open", url: base },
      { action: "text", selector: "#big", as: "big" },
      { action: "evaluate", expression: "%{big}.length" },
      { action: "open" },
      ...Array.from({ length: 15 }, () => ({ action: "evaluate", expression: "'é\"'.repeat(9000)" })),
      { action: "evaluate", expression: "'last'" },
    ] });
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(38_000);
    expect(Number(text.match(/--- step 3: evaluate\n\{"value":"(\d+)"\}/)![1])).toBeGreaterThan(99_000);
    expect(text).toContain('--- step 20: evaluate\n{"value":"last"}');
    const page = text.match(/--- step 4: open\n([^]*?)\n\[cut; the rest: (.*)\]/)!;
    expect(page[1]).toContain("title: Shop");
    expect(JSON.parse(await client.ok(JSON.parse(page[2]))).complete).toBe(true);
    const cut = JSON.parse(text.match(/--- step 5: evaluate\n(.*)/)![1]);
    let rest = "";
    for (let offset: number | undefined = cut.next_offset; offset !== undefined;) {
      const part = JSON.parse(await client.ok({ action: "read_result", handle: cut.result_handle, offset }));
      rest += part.text;
      offset = part.next_offset;
    }
    expect(cut.value + rest).toBe('é"'.repeat(9000));
    expect(cut.omitted_chars).toBe(rest.length);
  });

  it("closes the tab it could not open, and reports a tab that is gone", async () => {
    expect(await client.failBatch({ browser: "bad", continue_on_error: true, steps: [{ action: "open", url: "http://127.0.0.1:1" }, { action: "text" }] }))
      .toMatch(/^result: 0 of 2 steps done; failed: step 1 \(open\); 1 not run\n--- step 1: open FAILED\n.*ERR_/);
    expect(await client.fail({ action: "tabs", browser: "bad" })).toContain('"bad"');
    expect(await client.failBatch({ ref_id: "whole/t1", steps: [{ action: "text" }] })).toContain("0 of 1 steps done");
  });

  it("answers when time runs out, naming the unfinished step, and runs nothing after it", async () => {
    const opened = await direct({ browser: "slow", steps: [{ action: "open", url: base }] });
    const refId = opened.text.match(/^ref_id: (\S+)/)![1];
    const { text, failed } = await direct({ ref_id: refId, steps: [
      { action: "evaluate", expression: "window.first = 1" },
      { action: "wait", ms: 1500 },
      { action: "evaluate", expression: "window.third = 1" },
    ] }, AbortSignal.timeout(700));
    expect(failed).toBe(true);
    expect(text).toContain("result: 1 of 3 steps done; out of time during step 2 (wait), which may still finish; 1 not run");
    const after = await direct({ ref_id: refId, steps: [{ action: "evaluate", expression: "[window.first, window.third]" }] });
    expect(after.text.replace(/\\n|\s/g, "")).toContain("[1,null]");
  });

  it.each([["launch", Chrome.prototype], ["open", Tabs.prototype], ["navigate", Tabs.prototype]] as const)("keeps no tab when time runs out during %s", async (method, owner) => {
    const original = (owner as any)[method];
    let release = () => {};
    const held = new Promise<void>((resolve) => { release = resolve; });
    const spies = [vi.spyOn(Tabs.prototype, "open"), vi.spyOn(Tabs.prototype, "navigate")];
    const delayed = vi.spyOn(owner as any, method).mockImplementation(async function (this: unknown, ...args: unknown[]) {
      await held;
      return original.apply(this, args);
    });
    try {
      const { text, failed } = await direct({ browser: `late-${method}`, steps: [{ action: "open", url: base }, { action: "evaluate", expression: "1" }] }, AbortSignal.timeout(1500));
      expect({ text, failed }).toEqual({ text: "result: 0 of 2 steps done; out of time during step 1 (open), and a new tab may still be open; 1 not run", failed: true });
      release();
      await vi.waitFor(async () => {
        const list = await surface.handle("browser", { action: "tabs", browser: `late-${method}` }, {} as Context).catch((error) => ({ content: [{ text: String(error) }], isError: true }));
        expect((list.content[0] as { text: string }).text).toContain(`Headless browser "late-${method}" was closed.`);
      }, 10_000);
      if (method === "launch") expect(Tabs.prototype.open).not.toHaveBeenCalled();
      if (method !== "navigate") expect(Tabs.prototype.navigate).not.toHaveBeenCalled();
    } finally {
      delayed.mockRestore();
      for (const spy of spies) spy.mockRestore();
    }
  });
});
