import { mkdtempSync, readFileSync, existsSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Runs, type TabHost } from "../src/browser/runs.js";
import { closeBrowsers, createBrowserSurface } from "../src/browser/surface.js";
import { parseWorkflow } from "../src/browser/workflow-file.js";

vi.mock("node:timers/promises", () => {
  const setTimeout = (ms: number, value?: unknown) => new Promise((resolve) => { globalThis.setTimeout(resolve, ms, value); });
  return { setTimeout, default: { setTimeout } };
});

const SITE = `<title>Bank</title><form action="/code"><label>Password <input name="p" type="password"></label><button>Sign in</button></form>`;
const CODE = `<title>Bank</title><form action="/home"><label>Code <input name="c"></label><button>Verify</button></form>`;

describe("pausing for the user", { timeout: 30_000 }, () => {
  const surface = createBrowserSurface();
  const server = createServer((request, response) => {
    const page = request.url!.startsWith("/code") ? CODE : request.url!.startsWith("/home") ? "<title>Bank</title><h1>Your accounts</h1>" : SITE;
    response.setHeader("content-type", "text/html").end(page);
  });
  let base: string;
  let folder: string;
  const call = async (tool: string, args: Record<string, unknown>) => {
    const result = await surface.handle(tool, args, {} as never);
    return { failed: result.isError, text: (result.content[0] as { text: string }).text };
  };
  const ok = async (tool: string, args: Record<string, unknown>) => {
    const { failed, text } = await call(tool, args);
    expect(failed, text).toBe(false);
    return text;
  };
  const open = async (browser = "bank") => (await ok("browser", { action: "open", browser, url: base })).match(/^ref_id: (\S+)|^opened: (\S+)/m)!.slice(1).find(Boolean)!;
  const runOf = (text: string) => /^run: (\S+)/m.exec(text)![1];

  beforeAll(async () => {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  });
  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), "ah-pause-"));
    vi.stubEnv("AGENT_HANDS_NOTIFY_COMMAND", `printf %s > '${folder}/told'; true`);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(folder, { recursive: true, force: true });
  });
  afterAll(async () => {
    await closeBrowsers();
    server.closeAllConnections();
    server.close();
  });

  it("answers at once, leaves the tab free, and goes on after the login and the code", async () => {
    vi.stubEnv("AGENT_HANDS_NOTIFY_COMMAND", `f() { printf %s "$1" > '${folder}/told'; }; f`);
    const ref_id = await open();
    const began = Date.now();
    const waiting = await ok("browser_batch", { ref_id, steps: [
      { action: "pause", need: "Sign in to the bank", text: "Your accounts" },
      { action: "text", selector: "h1" },
    ] });
    expect(Date.now() - began).toBeLessThan(5_000);
    expect(waiting).toContain("state: waiting for the user at step 1 of 2: Sign in to the bank. They have a notification");
    expect(readFileSync(join(folder, "told"), "utf8")).toBe("Sign in to the bank");
    await ok("browser", { action: "click", ref_id, role: "button", name: "Sign in" });
    await ok("browser", { action: "click", ref_id, role: "button", name: "Verify" });
    const done = await ok("browser_batch", { run: runOf(waiting) });
    expect(done).toContain("state: done, 2 steps");
    expect(done).toMatch(/Answered after \d+ seconds/);
    expect(done).toContain("Your accounts");
  });

  it("works as a single call, says when nobody was told, and can be stopped", async () => {
    vi.stubEnv("AGENT_HANDS_NOTIFY_COMMAND", "exit 1;");
    const ref_id = await open();
    const waiting = await ok("browser", { action: "pause", ref_id, need: "Sign in", url: "/home" });
    expect(waiting).toContain("No notification could be shown, so tell them");
    const run = runOf(waiting);
    expect((await call("browser_batch", { run, continue: true })).text).toContain("is waiting for the user");
    expect(await ok("browser_batch", { run, stop: true })).toContain("paused before step 1, as asked");
  });

  it("answers again at a second pause, and refuses a pause in cases", async () => {
    const steps = [{ action: "pause", need: "Give the password", text: "Code" }, { action: "pause", need: "Give the code", text: "Your accounts" }];
    const ref_id = await open();
    const first = await ok("browser_batch", { ref_id, steps });
    expect(first).toContain("Give the password");
    await ok("browser", { action: "click", ref_id, role: "button", name: "Sign in" });
    const second = await ok("browser_batch", { run: runOf(first) });
    expect(second).toContain("waiting for the user at step 2 of 2: Give the code");
    expect(second).toMatch(/http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{48}/);
    await ok("browser_batch", { run: runOf(first), stop: true });
    expect((await call("browser_batch", { browser: "bank", steps: [{ action: "open", url: base }, ...steps], cases: [{}, {}] })).text).toContain("cannot run in cases");
  });

  it("fails when nobody answers in time, and soon after the tab is closed", async () => {
    const late = await ok("browser", { action: "pause", ref_id: await open(), need: "Sign in", text: "Your accounts", timeout_ms: 1500 });
    const { failed, text } = await call("browser_batch", { run: runOf(late) });
    expect(failed).toBe(true);
    expect(text).toContain("The user did not do this in");
    const ref_id = await open();
    const waiting = await ok("browser", { action: "pause", ref_id, need: "Sign in", text: "Your accounts" });
    await ok("browser", { action: "close", ref_id });
    expect((await call("browser_batch", { run: runOf(waiting) })).failed).toBe(true);
  });

  it("refuses a pause that says nothing to do or has no end", async () => {
    const ref_id = await open();
    expect((await call("browser", { action: "pause", ref_id, text: "x" })).text).toContain("pause needs need");
    expect((await call("browser", { action: "pause", ref_id, need: "Sign in" })).text).toContain("what shows that it is done");
    expect((await call("browser", { action: "pause", ref_id, need: "Sign in", text: "x", timeout_ms: 90_000_000 })).text).toContain("up to 24 hours");
    expect(existsSync(join(folder, "told"))).toBe(false);
  });

  it("goes on when the user answers after 30 minutes", async () => {
    vi.useFakeTimers();
    try {
      let answered = false;
      const cleared = vi.fn();
      const host: TabHost = {
        checkerFor: () => ({ action, ...fields }) => ({ action: action as string, fields }),
        hold: async (_, work) => work("1", async (action) => {
          if (action === "wait" && !answered) throw Object.assign(new Error("late"), { code: "timeout" });
          return { result: action };
        }),
        close: async () => {},
        tellUser: async () => ({ told: true, clear: cleared }),
      };
      const runs = new Runs(host, {});
      const run = runs.begin({ workflow: parseWorkflow({ name: "x", steps: [{ action: "pause", need: "Sign in", text: "x" }, { action: "reload" }] }, "x"), given: {}, refId: "1", allowSubmits: false });
      expect((await runs.wait(run)).state).toBe("waiting");
      await vi.advanceTimersByTimeAsync(30 * 60_000);
      expect(run.state).toBe("waiting");
      answered = true;
      await vi.advanceTimersByTimeAsync(1_000);
      expect(run.state).toBe("done");
      expect(cleared).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });
});
