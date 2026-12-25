import { afterEach, describe, expect, it, vi } from "vitest";
import { createServer, type Socket } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocket } from "ws";
import { Bridge } from "../src/browser/cdp/bridge.js";
import { attachFrames, encode, type HostMessage } from "../src/browser/cdp/extension.js";

type Message = Record<string, any>;

const userAgent = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/143.0.0.0 Safari/537.36";
const fine = (message: HostMessage, reply: (...messages: HostMessage[]) => void) => { if (message.kind === "cdp" && /^(Page|Runtime)/.test(message.method!)) { reply({ id: message.id, ok: true, result: {} }); return true; } };

describe("the bridge between the engine and the user's Chrome", () => {
  const cleanups: Array<() => unknown> = [];
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
    vi.unstubAllEnvs();
  });

  async function connect(answer: (message: HostMessage, reply: (...messages: HostMessage[]) => void) => boolean | void, before?: (bridge: Bridge) => Promise<unknown>) {
    const directory = await mkdtemp(join(tmpdir(), "ah-bridge-"));
    cleanups.push(() => rm(directory, { recursive: true, force: true }));
    vi.stubEnv("AGENT_HANDS_BROWSER_BROKER_SOCKET", join(directory, "s"));
    vi.stubEnv("AGENT_HANDS_BROWSER_CONTROLLER_DIR", join(directory, "c"));
    const asked: HostMessage[] = [];
    let chrome!: Socket;
    const server = createServer((socket) => {
      chrome = socket;
      attachFrames(socket, (message) => {
        const ok = (result: Message) => socket.write(encode({ id: message.id, ok: true, result }));
        if (message.kind === "auth") return void socket.write(encode({ kind: "auth", controllerId: message.controllerId, ok: true }));
        if (message.op === "version") return void ok({ userAgent });
        asked.push(message);
        if (answer(message, (...messages) => socket.write(Buffer.concat(messages.map(encode)))) === true) return;
        if (message.op === "createTarget") ok({ targetId: "7" });
        else if (message.op === "attach") ok({ sessionId: `s${message.tabId}` });
        else if (message.method === "Target.getTargetInfo") ok({ targetInfo: { targetId: `T${message.sessionId}`, type: "page", url: "about:blank" } });
        else if (message.method === "Emulation.setFocusEmulationEnabled") ok({});
      }, () => {});
    });
    await new Promise<void>((resolve) => server.listen(join(directory, "s"), resolve));
    cleanups.push(() => server.close());
    const bridge = await Bridge.start(2_000);
    cleanups.push(() => bridge.close());
    if (before) await before(bridge);
    const engine = new WebSocket(bridge.url);
    const heard: Message[] = [];
    engine.on("message", (data) => heard.push(JSON.parse(String(data))));
    await new Promise((resolve) => engine.once("open", resolve));
    let id = 0;
    const call = async (method: string, params: Message = {}, sessionId?: string) => {
      const mine = ++id;
      engine.send(JSON.stringify({ id: mine, method, params, sessionId }));
      return vi.waitFor(() => heard.find((message) => message.id === mine) ?? Promise.reject(new Error(`no reply to ${method}`)), 3000);
    };
    const send = (message: HostMessage) => chrome.write(encode(message));
    await call("Target.setAutoAttach", { autoAttach: true });
    return { bridge, engine, heard, call, asked, send };
  }

  it("keeps a reply ahead of the event that arrives with it", async () => {
    const { call, heard } = await connect((message, reply) => {
      if (message.method !== "Page.getFrameTree" && message.method !== "Emulation.setFocusEmulationEnabled") return;
      reply({ id: message.id, ok: true, result: {} }, { kind: "event", sessionId: message.sessionId, method: "Runtime.executionContextCreated", params: {} });
      return true;
    });
    const opened = await call("Target.createTarget", { url: "about:blank" });
    await vi.waitFor(() => expect(heard.slice(-3).map(({ id, method }) => id ?? method)).toEqual(["Target.attachedToTarget", opened.id, "Runtime.executionContextCreated"]));
    const { id } = await call("Page.getFrameTree", {}, "s7");
    await vi.waitFor(() => expect(heard.at(-1)?.method).toBe("Runtime.executionContextCreated"));
    expect(heard.at(-2)?.id).toBe(id);
  });

  it("passes on other tabs' events while a tab opens, and introduces the new tab before its first reply and event", async () => {
    let hold: (() => void) | undefined;
    const { engine, heard, call, send } = await connect((message, reply) => {
      if (message.method !== "Target.getTargetInfo" || message.sessionId !== "s7") return fine(message, reply);
      hold = () => reply({ id: message.id, ok: true, result: { targetInfo: { targetId: "Ts7", type: "page" } } });
      return true;
    }, (bridge) => bridge.claim(8));
    const before = heard.length;
    engine.send(JSON.stringify({ id: 99, method: "Target.createTarget" }));
    await vi.waitFor(() => expect(hold).toBeDefined());
    send({ kind: "event", sessionId: "s8", method: "Page.loadEventFired", params: {} });
    await vi.waitFor(() => expect(heard).toHaveLength(before + 1));
    hold!();
    await vi.waitFor(() => expect(heard.some(({ id }) => id === 99)).toBe(true));
    await call("Page.enable", {}, "s7");
    send({ kind: "event", sessionId: "s7", method: "Page.frameNavigated", params: {} });
    await vi.waitFor(() => expect(heard.at(-1)?.method).toBe("Page.frameNavigated"));
    expect(heard.slice(before).map(({ id, method }) => method ?? (id === 99 ? "created" : "enabled"))).toEqual(["Page.loadEventFired", "Target.attachedToTarget", "created", "enabled", "Page.frameNavigated"]);
  });

  it("asks for no tab group when the setting is off", async () => {
    vi.stubEnv("AGENT_HANDS_TAB_GROUP", "0");
    const { call, asked } = await connect(() => {});
    await call("Target.createTarget", { url: "http://x/" }).finally(() => vi.unstubAllEnvs());
    expect(asked[0]).toMatchObject({ op: "createTarget", group: false });
  });

  it("opens tabs in the background and introduces the tabs a page opens with their opener", async () => {
    const { call, heard, asked, send } = await connect(() => {});
    expect((await call("Target.createTarget", { url: "http://x/" })).result).toEqual({ targetId: "Ts7" });
    expect(asked[0]).toMatchObject({ op: "createTarget", background: true });
    expect(asked[0]).not.toHaveProperty("group");
    expect(asked[1]).toMatchObject({ op: "attach", frames: true });
    send({ kind: "opened", tabId: 8, openerTabId: 7 });
    await vi.waitFor(() => expect(heard.filter(({ method }) => method === "Target.attachedToTarget").map(({ params }) => params.targetInfo.openerId)).toEqual([undefined, "Ts7"]));
    send({ kind: "detached", tabId: 8, sessionId: "s8" });
    await vi.waitFor(() => expect(heard.at(-1)).toMatchObject({ method: "Target.detachedFromTarget", params: { sessionId: "s8" } }));
  });

  it("introduces tabs claimed before the engine connects, and a pop-up opened while its opener is attached", async () => {
    let hold: (() => void) | undefined;
    const { bridge, heard, send, asked } = await connect((message, reply) => {
      if (message.sessionId !== "s8" || message.method !== "Target.getTargetInfo") return;
      hold = () => reply({ id: message.id, ok: true, result: { targetInfo: { targetId: "Ts8", type: "page" } } });
      return true;
    }, (bridge) => bridge.claim(7));
    const introduced = () => heard.filter(({ method }) => method === "Target.attachedToTarget").map(({ params }) => [params.targetInfo.targetId, params.targetInfo.openerId]);
    expect(introduced()).toEqual([["Ts7", undefined]]);
    void bridge.claim(8);
    await vi.waitFor(() => expect(hold).toBeDefined());
    send({ kind: "opened", tabId: 9, openerTabId: 8 });
    await vi.waitFor(() => expect(asked.at(-1)).toMatchObject({ method: "Emulation.setFocusEmulationEnabled", sessionId: "s9" }));
    hold!();
    await vi.waitFor(() => expect(introduced()).toEqual([["Ts7", undefined], ["Ts8", undefined], ["Ts9", "Ts8"]]));
  });

  it("leaves nothing attached or open when a tab can't be set up", async () => {
    const { bridge, call, asked } = await connect((message, reply) => {
      if (message.method === "Emulation.setFocusEmulationEnabled") reply({ id: message.id, ok: false, error: { message: "no" } });
      else if (message.op === "detach" || message.op === "closeTab") reply({ id: message.id, ok: true, result: {} });
      else return;
      return true;
    });
    await expect(bridge.claim(8)).rejects.toThrow("no");
    expect(asked.at(-1)).toMatchObject({ op: "detach", sessionId: "s8" });
    expect((await call("Target.createTarget")).error.message).toBe("no");
    expect(asked.at(-1)).toMatchObject({ op: "closeTab", tabId: 7 });
  });

  it.each([
    ["succeeds", { ok: true, result: {} }, false, { result: { success: true } }],
    ["fails as the first goes through", { ok: false, error: { message: "no" } }, true, { result: { success: true } }],
    ["fails", { ok: false, error: { message: "no" } }, false, { error: { message: "no" } }],
  ])("asks again when a page does not let a tab close, and the second request %s", async (_, answer, firstGoesThrough, outcome) => {
    let first: unknown;
    const { call, asked } = await connect((message, reply) => {
      if (message.op !== "closeTab") return;
      if (first === undefined) first = message.id;
      else {
        reply({ id: message.id, ...answer });
        if (firstGoesThrough) reply({ id: first, ok: true, result: {} });
      }
      return true;
    });
    const { targetId } = (await call("Target.createTarget")).result as { targetId: string };
    expect(await call("Target.closeTarget", { targetId })).toMatchObject(outcome);
    expect(asked.filter(({ op }) => op === "closeTab")).toHaveLength(2);
  });

  it("answers a request to bring a tab forward without passing it on", async () => {
    const { call, asked } = await connect(() => {});
    await call("Target.createTarget");
    const before = asked.length;
    expect((await call("Page.bringToFront", {}, "s7")).result).toEqual({});
    expect(asked).toHaveLength(before);
  });

  it("reads and sets the browser's cookies through a claimed tab, and won't clear them all", async () => {
    const { call, asked } = await connect((message, reply) => {
      if (!message.method?.startsWith("Storage.")) return;
      reply({ id: message.id, ok: true, result: { cookies: [{ name: "a" }] } });
      return true;
    });
    expect((await call("Storage.getCookies")).error.message).toContain("Claim a tab");
    await call("Target.createTarget");
    expect((await call("Storage.getCookies", { browserContextId: "x" })).result).toEqual({ cookies: [{ name: "a" }] });
    expect(asked.at(-1)).toMatchObject({ sessionId: "s7", method: "Storage.getCookies", params: {} });
    await call("Storage.setCookies", { cookies: [{ name: "b" }] });
    expect(asked.at(-1)).toMatchObject({ method: "Storage.setCookies", params: { cookies: [{ name: "b" }] } });
    expect((await call("Storage.clearCookies")).error.message).toContain("sign the user out");
  });

  it("names the user's real browser", async () => {
    const { call } = await connect(() => {});
    expect((await call("Browser.getVersion")).result).toMatchObject({ product: "Chrome/143.0.0.0", userAgent });
  });

  it("gives a second session on a tab its events until it detaches", async () => {
    const { call, heard, asked, send } = await connect(fine);
    await call("Target.createTarget");
    const { result: { sessionId } } = await call("Target.attachToTarget", { targetId: "Ts7", flatten: true }, "browser");
    await call("Page.enable", {}, sessionId);
    expect(asked.at(-1)).toMatchObject({ method: "Page.enable", sessionId: "s7" });
    send({ kind: "event", sessionId: "s7", method: "Page.windowOpen", params: {} });
    await vi.waitFor(() => expect(heard.filter(({ method }) => method === "Page.windowOpen").map((event) => event.sessionId)).toEqual(["s7", sessionId]));
    await call("Target.detachFromTarget", { sessionId }, "browser");
    send({ kind: "event", sessionId: "s7", method: "Page.windowOpen", params: {} });
    await vi.waitFor(() => expect(heard.filter(({ method }) => method === "Page.windowOpen")).toHaveLength(3));
    await call("Page.enable", {}, sessionId).catch(() => {});
    expect(asked.at(-1)?.sessionId).toBe(sessionId);
  });

  it("refuses commands for the whole browser and passes Chrome's refusals on", async () => {
    const { call } = await connect((message, reply) => {
      if (message.method !== "Page.enable") return;
      reply({ id: message.id, ok: false, error: { message: "Unknown or detached browser session." } });
      return true;
    });
    expect((await call("Browser.close")).error.message).toBe("Browser.close is not available for the whole browser in the user's Chrome.");
    expect((await call("Target.closeTarget", { targetId: "elsewhere" })).error.message).toBe("No claimed tab has the target elsewhere.");
    expect((await call("Page.enable", {}, "gone")).error.message).toBe("Unknown or detached browser session.");
  });

  it("takes one engine, only at its secret address, and closes with it", async () => {
    const { bridge, engine } = await connect(() => {});
    const ends = (url: string) => new Promise((resolve) => { const socket = new WebSocket(url); socket.once("close", () => resolve("refused")).once("error", () => {}); });
    expect(await ends(bridge.url)).toBe("refused");
    expect(await ends(new URL(bridge.url).origin.replace("null", "") || bridge.url.replace(/\/[0-9a-f]+$/, "/"))).toBe("refused");
    expect(engine.readyState).toBe(WebSocket.OPEN);
    engine.close();
    await vi.waitFor(async () => expect(await ends(bridge.url)).toBe("refused"));
    await expect(bridge.list()).rejects.toThrow();
  });
});
