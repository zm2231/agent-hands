import { beforeEach, describe, expect, it, vi } from "vitest";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createContext, runInContext } from "node:vm";

type Message = Record<string, any>;

function event() {
  const listeners: Array<(...args: any[]) => unknown> = [];
  return { addListener: (listener: (...args: any[]) => unknown) => listeners.push(listener), fire: (...args: any[]) => listeners.forEach((listener) => listener(...args)) };
}

const settle = async () => { for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve)); };

async function load(shown: Message = {}) {
  const tabs = new Map<number, Message>([[1, { id: 1, windowId: 10, active: true }], [2, { id: 2, windowId: 10, active: false }]]);
  const windows: Message[] = [{ id: 10, focused: true }];
  const groups: Message[] = [];
  const did: string[] = [];
  const files: Message[] = [];
  const expire: Array<() => void> = [];
  const posted: Message[] = [];
  const port = { onMessage: event(), onDisconnect: event(), postMessage: (message: Message) => posted.push(JSON.parse(JSON.stringify(message))) };
  const connect = event();
  const chrome = {
    runtime: { getURL: (path: string) => path, getContexts: async () => [{}], connectNative: () => port, onConnect: connect, onStartup: event() },
    offscreen: { createDocument: async () => {}, closeDocument: async () => {} },
    alarms: { create() {}, clear: async () => true, get: async () => undefined, onAlarm: event() },
    debugger: {
      attach: async ({ tabId }: Message) => { did.push(`attach ${tabId}`); },
      detach: async ({ tabId }: Message) => { did.push(`detach ${tabId}`); },
      sendCommand: async (target: Message, method: string) => { did.push(`${method} ${JSON.stringify(target)}`); return undefined; },
      onEvent: event(), onDetach: event(),
    },
    tabs: {
      query: async ({ active }: Message) => [...tabs.values()].filter((tab) => !active || tab.active),
      get: async (id: number) => tabs.get(id),
      create: async (options: Message) => { did.push(`create ${JSON.stringify(options)}`); return { id: 5, windowId: 1 }; },
      group: async ({ groupId }: Message) => { did.push(`group ${groupId ?? "new"}`); if (groupId === undefined) groups.push({ id: 70 + groups.length }); return groupId ?? groups.at(-1)!.id; },
      update: async (id: number) => { did.push(`activate ${id}`); return tabs.get(id); },
      remove: async (id: number) => { did.push(`remove ${id}`); },
      onActivated: event(), onRemoved: event(),
    },
    windows: { getAll: async () => windows, update: async (id: number, { focused }: Message) => { did.push(`focus ${id} ${focused}`); }, onRemoved: event(), onFocusChanged: event() },
    webNavigation: { onCreatedNavigationTarget: event(), onCommitted: event() },
    tabGroups: {
      query: async ({ title }: Message) => { await settle(); return groups.filter((group) => group.title === title); },
      update: async (id: number, change: Message) => { did.push(`group ${id} ${JSON.stringify(change)}`); Object.assign(groups.find((group) => group.id === id)!, change); },
      onUpdated: event(), onRemoved: event(),
    },
    notifications: { getAll: async () => shown, create: async (id: string, { message }: Message) => { did.push(`notice ${id}: ${message}`); }, clear: async (id: string) => { did.push(`clear ${id}`); }, onClicked: event() },
    downloads: { search: async ({ id }: Message) => files.filter((file) => file.id === id), onCreated: event(), onChanged: event() },
  };
  let uuid = 0;
  runInContext(await readFile(join(import.meta.dirname, "../extension/background.js"), "utf8"), createContext({ chrome, Date, navigator: { userAgent: "Mozilla/5.0 (Macintosh) Chrome/143.0.0.0" }, crypto: { randomUUID: () => `s${++uuid}` }, setTimeout: (run: () => void, ms: number) => { if (ms === 1000) expire.push(run); return 1; }, clearTimeout() {} }));
  await settle();
  let id = 0;
  const ask = async (controllerId: string, message: Message) => {
    const mine = ++id;
    port.onMessage.fire({ ...message, id: mine, controllerId });
    await settle();
    return posted.find((reply) => reply.id === mine)!;
  };
  const download = async (url: string) => {
    const file: Message = { id: files.length + 1, url, finalUrl: url, state: "in_progress", filename: "/d/a.csv", fileSize: 3 };
    files.push(file);
    chrome.downloads.onCreated.fire(file);
    await settle();
    file.state = "complete";
    chrome.downloads.onChanged.fire({ id: file.id, state: { current: "complete" } });
    await settle();
    return posted.filter(({ kind, params }) => kind === "download" && params.id === String(file.id));
  };
  return { chrome, tabs, groups, did, posted, ask, expire, port, download };
}

describe("the extension's bridge messages", () => {
  let page: Awaited<ReturnType<typeof load>>;
  beforeEach(async () => { page = await load(); });

  it("sends a session without frames the events it always got, and nothing about new tabs", async () => {
    const { chrome, posted, ask, did } = page;
    await ask("a", { kind: "control", op: "attach", tabId: 2 });
    chrome.debugger.onEvent.fire({ tabId: 2 }, "Page.loadEventFired", { timestamp: 1 });
    expect(posted.at(-1)).toEqual({ kind: "event", controllerId: "a", sessionId: "s1", method: "Page.loadEventFired", params: { timestamp: 1 } });
    chrome.debugger.onEvent.fire({ tabId: 2 }, "Target.attachedToTarget", { sessionId: "child" });
    expect(posted.at(-1)).toMatchObject({ sessionId: "child" });
    const before = posted.length;
    chrome.webNavigation.onCreatedNavigationTarget.fire({ sourceTabId: 2, tabId: 3 });
    await settle();
    expect(posted).toHaveLength(before);
    await ask("a", { kind: "control", op: "createTarget", url: "http://x/" });
    expect(did.at(-1)).toBe('create {"url":"http://x/"}');
  });

  it("routes commands and events to the frames of a bridged tab, for its owner only", async () => {
    const { chrome, posted, ask, did } = page;
    await ask("a", { kind: "control", op: "attach", tabId: 2, frames: true });
    chrome.debugger.onEvent.fire({ tabId: 2 }, "Target.attachedToTarget", { sessionId: "frame" });
    expect(posted.at(-1)).toMatchObject({ sessionId: "s1", method: "Target.attachedToTarget" });
    chrome.debugger.onEvent.fire({ tabId: 2, sessionId: "frame" }, "Runtime.consoleAPICalled", {});
    expect(posted.at(-1)).toMatchObject({ sessionId: "frame" });
    expect(await ask("a", { kind: "cdp", sessionId: "frame", method: "Page.enable" })).toMatchObject({ ok: true, result: {} });
    expect(did.at(-1)).toBe('Page.enable {"tabId":2,"sessionId":"frame"}');
    expect(await ask("b", { kind: "cdp", sessionId: "frame", method: "Page.enable" })).toMatchObject({ ok: false });
    await ask("a", { kind: "control", op: "detach", sessionId: "s1" });
    expect(await ask("a", { kind: "cdp", sessionId: "frame", method: "Page.enable" })).toMatchObject({ ok: false });
  });

  it("reports the downloads its tab starts, and never the user's own", async () => {
    const { chrome, ask, download, posted } = page;
    const url = "http://x/a.csv";
    await ask("a", { kind: "control", op: "attach", tabId: 2, frames: true });
    chrome.debugger.onEvent.fire({ tabId: 2 }, "Page.downloadWillBegin", { url });
    expect(await download(url)).toMatchObject([{ tabId: 2, params: { state: "running" } }, { controllerId: "a", params: { state: "done", file: "/d/a.csv", bytes: 3, name: "a.csv" } }]);
    expect(await download(url)).toEqual([]);

    chrome.webNavigation.onCreatedNavigationTarget.fire({ sourceTabId: 2, tabId: 3, url });
    expect(await download("http://x/other")).toEqual([]);
    chrome.tabs.onRemoved.fire(3);
    expect(await download(url)).toMatchObject([{ tabId: 2 }, { tabId: 2 }]);

    chrome.webNavigation.onCreatedNavigationTarget.fire({ sourceTabId: 2, tabId: 4, url });
    chrome.debugger.onEvent.fire({ tabId: 4 }, "Page.downloadWillBegin", { url });
    expect(await download(url)).toMatchObject([{ tabId: 2 }, { tabId: 2 }]);
    chrome.tabs.onRemoved.fire(4);
    expect(await download(url)).toEqual([]);

    chrome.webNavigation.onCreatedNavigationTarget.fire({ sourceTabId: 2, tabId: 5, url });
    expect(await download(url)).toEqual([]);
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + 2000);
    const before = posted.length;
    chrome.tabs.onRemoved.fire(5);
    await settle();
    vi.restoreAllMocks();
    expect(posted.slice(before).filter(({ kind }) => kind === "download")).toEqual([]);
  });

  it("asks for the user in its own tab only, and opens the tab when they click", async () => {
    const { chrome, ask, did } = page;
    await ask("a", { kind: "control", op: "attach", tabId: 2, frames: true });
    expect(await ask("b", { kind: "control", op: "notify", tabId: 2, need: "Sign in" })).toMatchObject({ ok: false });
    expect(await ask("a", { kind: "control", op: "notify", tabId: 2, need: "Sign in" })).toMatchObject({ ok: true });
    expect(did.at(-1)).toBe("notice agent-hands-2: Sign in");
    expect(did.filter((entry) => /^(activate|focus)/.test(entry))).toEqual([]);
    chrome.notifications.onClicked.fire("agent-hands-2");
    await settle();
    expect(did.slice(-3)).toEqual(["clear agent-hands-2", "activate 2", "focus 10 true"]);
    await ask("a", { kind: "control", op: "notify", tabId: 2, need: "Sign in" });
    await ask("a", { kind: "control", op: "notify", tabId: 2 });
    expect(did.at(-1)).toBe("clear agent-hands-2");
    await ask("a", { kind: "control", op: "notify", tabId: 2, need: "Sign in" });
    page.port.onMessage.fire({ kind: "control", op: "disconnect", controllerId: "a" });
    await settle();
    expect(did.slice(did.lastIndexOf("notice agent-hands-2: Sign in"))).toContain("clear agent-hands-2");
  });

  it("clears notices from before it restarted, and none of another kind", async () => {
    const { did } = await load({ "agent-hands-9": true, other: true });
    await settle();
    expect(did.filter((entry) => entry.startsWith("clear"))).toEqual(["clear agent-hands-9"]);
  });

  it("does not take a download of the user's for that of a page opened in a new tab", async () => {
    const { chrome, ask, download } = page;
    const url = "http://x/page";
    await ask("a", { kind: "control", op: "attach", tabId: 2, frames: true });
    chrome.webNavigation.onCreatedNavigationTarget.fire({ sourceTabId: 2, tabId: 3, url });
    chrome.webNavigation.onCommitted.fire({ tabId: 3, frameId: 0 });
    chrome.tabs.onRemoved.fire(3);
    expect(await download(url)).toEqual([]);
  });

  it("lets one controller claim a tab when two ask at once, and only its owner close it", async () => {
    const { ask, did } = page;
    const [first, second] = await Promise.all([ask("a", { kind: "control", op: "attach", tabId: 2, frames: true }), ask("b", { kind: "control", op: "attach", tabId: 2, frames: true })]);
    expect([first.ok, second.ok]).toEqual([true, false]);
    expect(did.filter((entry) => entry === "attach 2")).toHaveLength(1);
    expect(await ask("b", { kind: "control", op: "closeTab", tabId: 2 })).toMatchObject({ ok: false });
    expect(await ask("a", { kind: "control", op: "closeTab", tabId: 1 })).toMatchObject({ ok: false });
    expect(await ask("a", { kind: "control", op: "closeTab", tabId: 2 })).toMatchObject({ ok: true });
  });

  it("claims a tab the page opens and brings the user's tab back", async () => {
    const { chrome, tabs, posted, ask, did } = page;
    await ask("a", { kind: "control", op: "attach", tabId: 2, frames: true });
    tabs.set(3, { id: 3, windowId: 10, active: true });
    chrome.tabs.onActivated.fire({ tabId: 3, windowId: 10 });
    chrome.webNavigation.onCreatedNavigationTarget.fire({ sourceTabId: 2, tabId: 3 });
    await settle();
    expect(posted.at(-1)).toEqual({ kind: "opened", controllerId: "a", tabId: 3, openerTabId: 2 });
    expect(did.at(-1)).toBe("activate 1");
    expect(await ask("b", { kind: "control", op: "attach", tabId: 3 })).toMatchObject({ ok: false });
  });

  describe.each([[10, "focus 10 true"], [-1, "focus 11 false"]])("when the focus was on window %i", (focused, expected) => {
    it.each(["before", "after"])("puts it back when a pop-up window takes it %s the pop-up is reported", async (order) => {
      const { chrome, tabs, ask, did } = page;
      chrome.windows.onFocusChanged.fire(focused);
      await ask("a", { kind: "control", op: "attach", tabId: 2, frames: true });
      tabs.set(4, { id: 4, windowId: 11, active: true });
      if (order === "before") chrome.windows.onFocusChanged.fire(11);
      chrome.webNavigation.onCreatedNavigationTarget.fire({ sourceTabId: 2, tabId: 4 });
      await settle();
      if (order === "after") chrome.windows.onFocusChanged.fire(11);
      await settle();
      expect(did.at(-1)).toBe(expected);
    });
  });

  it("leaves the focus alone when a pop-up window never takes it, or the user picks the window later", async () => {
    const { chrome, tabs, ask, did, expire } = page;
    await ask("a", { kind: "control", op: "attach", tabId: 2, frames: true });
    tabs.set(4, { id: 4, windowId: 11, active: true });
    chrome.windows.onFocusChanged.fire(11);
    chrome.windows.onFocusChanged.fire(-1);
    chrome.webNavigation.onCreatedNavigationTarget.fire({ sourceTabId: 2, tabId: 4 });
    await settle();
    expire.forEach((run) => run());
    chrome.windows.onFocusChanged.fire(11);
    await settle();
    expect(did.some((entry) => entry.startsWith("focus"))).toBe(false);
  });

  it("never takes over a tab another controller claimed before the page that opened it was reported", async () => {
    const { chrome, tabs, posted, ask } = page;
    await ask("a", { kind: "control", op: "attach", tabId: 2, frames: true });
    tabs.set(3, { id: 3, windowId: 10, active: false });
    await ask("b", { kind: "control", op: "attach", tabId: 3, frames: true });
    chrome.webNavigation.onCreatedNavigationTarget.fire({ sourceTabId: 2, tabId: 3 });
    await settle();
    expect(posted.some(({ kind }) => kind === "opened")).toBe(false);
    expect(await ask("a", { kind: "control", op: "closeTab", tabId: 3 })).toMatchObject({ ok: false });
    expect(await ask("b", { kind: "control", op: "closeTab", tabId: 3 })).toMatchObject({ ok: true });
  });

  it("reports the tabs a claimed pop-up opens before the pop-up is attached", async () => {
    const { chrome, tabs, posted, ask } = page;
    await ask("a", { kind: "control", op: "attach", tabId: 2, frames: true });
    for (const id of [3, 4]) tabs.set(id, { id, windowId: 10, active: false });
    chrome.webNavigation.onCreatedNavigationTarget.fire({ sourceTabId: 2, tabId: 3 });
    chrome.webNavigation.onCreatedNavigationTarget.fire({ sourceTabId: 3, tabId: 4 });
    expect(posted.at(-1)).toEqual({ kind: "opened", controllerId: "a", tabId: 4, openerTabId: 3 });
  });

  it.each(["succeeds", "fails"])("keeps a new owner's claim when the first one leaves and its attach then %s", async (outcome) => {
    const { chrome, ask, did } = page;
    let finish!: () => void;
    const attach = chrome.debugger.attach;
    chrome.debugger.attach = async (target: Message) => {
      chrome.debugger.attach = attach;
      did.push("attach started");
      await new Promise<void>((resolve, reject) => { finish = outcome === "succeeds" ? resolve : () => reject(new Error("no")); });
    };
    const first = ask("a", { kind: "control", op: "attach", tabId: 2 });
    await settle();
    void ask("a", { kind: "control", op: "disconnect" });
    const second = ask("b", { kind: "control", op: "attach", tabId: 2 });
    await settle();
    expect(did).toEqual(["attach started"]);
    finish();
    await settle();
    expect(await ask("b", { kind: "control", op: "attach", tabId: 2 })).toMatchObject({ ok: true });
    expect(did.at(-1)).toBe("attach 2");
    expect(await ask("a", { kind: "control", op: "attach", tabId: 2 })).toMatchObject({ ok: false });
    await Promise.all([first, second]);
  });

  it("lets go of every tab as soon as the native host is gone", async () => {
    const { ask, did, port } = page;
    await ask("a", { kind: "control", op: "attach", tabId: 1 });
    await ask("a", { kind: "control", op: "attach", tabId: 2, frames: true });
    port.onDisconnect.fire();
    await settle();
    expect(did.slice(-2).sort()).toEqual(["detach 1", "detach 2"]);
  });

  it("puts the tabs agents open in one folded group, unless told not to", async () => {
    const { chrome, tabs, ask, did, posted } = page;
    const open = (id: number, more: Message = {}) => { chrome.tabs.create = async () => { tabs.set(id, { id, windowId: 10, groupId: -1 }); return { id, windowId: 10 }; }; return ask("a", { kind: "control", op: "createTarget", background: true, ...more }); };
    void open(5);
    void open(6);
    await vi.waitFor(() => expect(posted.filter(({ op }) => op === "createTarget")).toHaveLength(2));
    expect(did.filter((line) => line.startsWith("group"))).toEqual(["group new", 'group 70 {"title":"agents","color":"grey","collapsed":true}', "group 70"]);
    did.length = 0;
    await open(7, { group: false });
    expect(did).toEqual([]);
    chrome.tabs.create = async () => { tabs.set(9, { id: 9, windowId: 11, groupId: 33 }); return { id: 9, windowId: 10 }; };
    void ask("a", { kind: "control", op: "createTarget", background: true });
    await vi.waitFor(() => expect(posted.at(-1)).toMatchObject({ result: { targetId: "9" } }));
    expect(did).toEqual([]);
    chrome.tabs.group = async () => { throw new Error("Tabs cannot be edited right now"); };
    void open(8);
    await vi.waitFor(() => expect(posted.at(-1)).toMatchObject({ op: "createTarget", ok: true, result: { targetId: "8" } }));
  });

  it("folds a group a page unfolded by opening a tab, but not one the user opened or works in", async () => {
    const { chrome, tabs, groups, ask, did } = page;
    groups.push({ id: 70 });
    await ask("a", { kind: "control", op: "attach", tabId: 2, frames: true });
    tabs.set(3, { id: 3, windowId: tabs.get(2)!.windowId, groupId: 70, active: false });
    const pop = async () => { did.length = 0; chrome.webNavigation.onCreatedNavigationTarget.fire({ sourceTabId: 2, tabId: 3 }); await settle(); return did.filter((line) => line.startsWith("group")); };
    expect(await pop()).toEqual([]);
    chrome.tabGroups.onUpdated.fire({ id: 70, collapsed: false });
    expect(await pop()).toEqual(['group 70 {"collapsed":true}']);
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 400);
    expect(await pop()).toEqual([]);
    clock.mockRestore();
    for (const tab of tabs.values()) if (tab.active) tab.groupId = 70;
    expect(await pop()).toEqual([]);
  });

  it("closes a tab created for a controller that has left, and leaves no claim on it", async () => {
    const { chrome, ask, did } = page;
    let created!: () => void;
    chrome.tabs.create = async () => { await new Promise<void>((resolve) => { created = resolve; }); return { id: 5 }; };
    void ask("a", { kind: "control", op: "createTarget", background: true });
    await settle();
    void ask("a", { kind: "control", op: "disconnect" });
    created();
    await settle();
    expect(did.at(-1)).toBe("remove 5");
    expect(await ask("b", { kind: "control", op: "attach", tabId: 5 })).toMatchObject({ ok: true });
  });
});
