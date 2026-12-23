import { Chrome, Tabs } from "@zmerchant/browser-tabs";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fillStep } from "../src/browser/batch.js";
import { renderSteps } from "../src/browser/batch.js";
import { closeBrowserConnection, closeBrowsers, createBrowserSurface, ensureRoot } from "../src/browser/surface.js";
import { connectBrowser } from "./browser-client.js";
import { createFakeCDP } from "./fake-cdp.js";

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
    [{ browser: "qa", steps: [open, { action: "click", id: 4 }] }, "Step 2: unknown click field(s): id"],
    [{ browser: "qa", steps: [open, { action: "wait", ms: "100" }] }, 'Step 2: Argument "ms" must be an integer'],
    [{ steps: [open, { action: "wait", ms: 100 }] }, "Step 2: unsupported: wait works only in a headless browser"],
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

describe("in the user's Chrome", () => {
  afterEach(closeBrowserConnection);

  it("holds the tab for every step, then lets a waiting call in", async () => {
    const order: string[] = [];
    const client = createFakeCDP();
    const send = client.send.bind(client);
    client.send = async (method, params, sessionId) => {
      if (method !== "Runtime.evaluate") return send(method, params, sessionId);
      order.push(String(params?.expression));
      await new Promise((resolve) => setTimeout(resolve, 20));
      return { result: { value: `did ${params?.expression}` } };
    };
    await ensureRoot(async () => ({ client, extensionConnection: null }));
    const batch = direct({ ref_id: "ABCDEF12", steps: [{ action: "evaluate", expression: "one" }, { action: "evaluate", expression: "two" }] });
    await new Promise((resolve) => setTimeout(resolve, 10));
    const other = surface.handle("browser", { action: "evaluate", ref_id: "ABCDEF12", expression: "three" }, {} as Context);
    const { text, failed } = await batch;
    await other;
    expect(failed, text).toBe(false);
    expect(order).toEqual(["one", "two", "three"]);
    expect(text).toBe('ref_id: ABCDEF12\nresult: 2 of 2 steps done\n--- step 1: evaluate\n{"value":"did one"}\n--- step 2: evaluate\n{"value":"did two"}');
  });

  it("opens a new tab as its first step", async () => {
    await ensureRoot(async () => ({ client: createFakeCDP(), extensionConnection: null }));
    const { text, failed } = await direct({ steps: [{ action: "open", url: "https://example.com" }, { action: "open" }] });
    expect(failed, text).toBe(false);
    expect(text).toMatch(/^ref_id: NEWPAGE1\nresult: 2 of 2 steps done\n--- step 1: open\n\{"result":"Opened https:\/\/example.com"\}\n--- step 2: open\n/);
    expect(text).toContain("Click me");
  });

  const recorded = async (hold: string) => {
    const client = createFakeCDP();
    const send = client.send.bind(client);
    const sent: string[] = [];
    let release = () => {};
    const held = new Promise<void>((resolve) => { release = resolve; });
    client.send = async (method, params, sessionId) => {
      sent.push(method === "Target.closeTarget" ? `${method} ${params?.targetId}` : method);
      if (method === hold) await held;
      return send(method, params, sessionId);
    };
    await ensureRoot(async () => ({ client, extensionConnection: null }));
    return { sent, release };
  };
  const openThenEvaluate = [{ action: "open", url: "https://example.com" }, { action: "evaluate", expression: "1" }];
  const timedOutOpen = "result: 0 of 2 steps done; out of time during step 1 (open), so no tab was kept; 1 not run";

  it("creates no tab once time has run out", async () => {
    const { sent, release } = await recorded("Target.getTargets");
    expect(await direct({ steps: openThenEvaluate }, AbortSignal.timeout(50))).toEqual({ text: timedOutOpen, failed: true });
    release();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(sent).not.toContain("Target.createTarget");
  });

  it("closes a tab that arrives after time has run out", async () => {
    const { sent, release } = await recorded("Target.createTarget");
    expect(await direct({ steps: openThenEvaluate }, AbortSignal.timeout(50))).toEqual({ text: timedOutOpen, failed: true });
    release();
    await vi.waitFor(() => expect(sent).toContain("Target.closeTarget NEWPAGE1234567890"));
    expect(sent).not.toContain("Runtime.evaluate");
  });

  it("says that opening the tab failed and nothing else ran", async () => {
    const client = createFakeCDP();
    const send = client.send.bind(client);
    client.send = async (method, params, sessionId) => {
      if (method === "Target.createTarget") throw new Error("Chrome refused");
      return send(method, params, sessionId);
    };
    await ensureRoot(async () => ({ client, extensionConnection: null }));
    expect(await direct({ steps: openThenEvaluate })).toEqual({ text: "result: 0 of 2 steps done; failed: step 1 (open); 1 not run\n--- step 1: open FAILED\nChrome refused", failed: true });
  });

  it("runs neither a batch nor a single action whose time ran out in the tab's queue", async () => {
    const { sent, release } = await recorded("Runtime.evaluate");
    const evaluate = { action: "evaluate", expression: "1" };
    const first = direct({ ref_id: "ABCDEF12", steps: [evaluate] });
    await vi.waitFor(() => expect(sent).toContain("Runtime.evaluate"));
    const single = surface.handle("browser", { ...evaluate, ref_id: "ABCDEF12" }, { signal: AbortSignal.timeout(50) } as Context).catch(() => {});
    expect((await direct({ ref_id: "ABCDEF12", steps: [evaluate, evaluate] }, AbortSignal.timeout(50))).text)
      .toBe("ref_id: ABCDEF12\nresult: 0 of 2 steps done; out of time waiting for other calls in this tab; 2 not run");
    release();
    await Promise.all([first, single]);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(sent.filter((method) => method === "Runtime.evaluate")).toHaveLength(1);
  });
});

describe("a tab taken away while a batch works in it", () => {
  afterEach(closeBrowserConnection);
  const evaluate = (expression: string) => ({ action: "evaluate", expression });
  const single = (args: Record<string, unknown>) => surface.handle("browser", args, {} as Context);

  async function holding(expression: string) {
    const events: string[] = [];
    let release = () => {};
    const held = new Promise<void>((resolve) => { release = resolve; });
    const connect = async () => {
      const client = createFakeCDP();
      const send = client.send.bind(client);
      client.send = async (method, params, sessionId) => {
        if (method !== "Runtime.evaluate") return send(method, params, sessionId);
        events.push(`start ${params?.expression}`);
        if (params?.expression === expression) await held;
        events.push(`end ${params?.expression}`);
        return { result: { value: "done" } };
      };
      return { client, extensionConnection: null };
    };
    await ensureRoot(connect);
    return { events, release, connect };
  }

  it.each([["the tab", { ref_id: "ABCDEF12" }], ["every tab", {}]])("runs nothing over the held step after stop on %s, and says what was left", async (_, which) => {
    const { events, release, connect } = await holding("one");
    const batch = direct({ ref_id: "ABCDEF12", steps: [evaluate("zero"), evaluate("one"), evaluate("two")] });
    await vi.waitFor(() => expect(events).toContain("start one"));
    await single({ action: "stop", ...which });
    await ensureRoot(connect);
    const later = single({ ...evaluate("later"), ref_id: "ABCDEF12" });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(events).not.toContain("start later");
    release();
    const { text, failed } = await batch;
    await later;
    expect(failed).toBe(true);
    expect(text).toContain("result: 2 of 3 steps done; failed: step 3 (evaluate)\n");
    expect(text).toContain("The connection to this tab was closed before this ran.");
    expect(events).toEqual(["start zero", "end zero", "start one", "end one", "start later", "end later"]);
  });

  it("closes a new tab it could not attach to, or says it may be open", async () => {
    for (const closes of [true, false]) {
      const client = createFakeCDP();
      const send = client.send.bind(client);
      const closed: unknown[] = [];
      client.send = async (method, params, sessionId) => {
        if (method === "Target.attachToTarget") throw new Error("attach refused");
        if (method === "Target.closeTarget") closed.push(params?.targetId);
        if (method === "Target.closeTarget" && !closes) throw new Error("no");
        return send(method, params, sessionId);
      };
      await ensureRoot(async () => ({ client, extensionConnection: null }));
      const { text } = await direct({ steps: [{ action: "open", url: "https://example.com" }] });
      expect(closed).toEqual(["NEWPAGE1234567890"]);
      expect(text).toContain("attach refused");
      expect(text.includes("The new tab NEWPAGE1 may still be open.")).toBe(!closes);
      await closeBrowserConnection();
    }
  });

  it("forgets a closed tab's element numbers even when its connection had ended", async () => {
    const client = createFakeCDP();
    const send = client.send.bind(client);
    let gone = false;
    client.send = async (method, params, sessionId) => {
      if (method === "Target.getTargets" && gone) return { targetInfos: [] };
      return send(method, params, sessionId);
    };
    await ensureRoot(async () => ({ client, extensionConnection: null }));
    const read = async () => ((await single({ action: "open", ref_id: "ABCDEF12" })).content[0] as { text: string }).text;
    const before = await read();
    await single({ action: "stop", ref_id: "ABCDEF12" });
    expect(await read()).not.toContain(before.match(/\[\d+\] button/)![0]);
    await single({ action: "stop", ref_id: "ABCDEF12" });
    gone = true;
    await single({ action: "tabs" });
    gone = false;
    expect(await read()).toContain("[1] button");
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
      expect({ text, failed }).toEqual({ text: "result: 0 of 2 steps done; out of time during step 1 (open), so no tab was kept; 1 not run", failed: true });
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
