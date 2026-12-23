const sessions = new Map();
const tabOwners = new Map();
const frames = new Map();
const recentTabs = new Map();
const NO_WINDOW = -1;
const RECENT_TABS = 20;
const FOCUS_MS = 500;
let focusedWindow = NO_WINDOW;
let nativePort;
let nativeTimer;
let stableTimer;
let nativeAttempts = 0;

const NATIVE_BACKOFF_MIN_MS = 1000;
const NATIVE_BACKOFF_MAX_MS = 2000;
const MAX_NATIVE_ATTEMPTS = 5;
const NATIVE_STABLE_MS = 10_000;
const RECONNECT_ALARM = "agent-hands-reconnect";
let nativeBackoff = NATIVE_BACKOFF_MIN_MS;

async function ensureOffscreen() {
  const contexts = await chrome.runtime.getContexts({ contextTypes: ["OFFSCREEN_DOCUMENT"], documentUrls: [chrome.runtime.getURL("offscreen.html")] });
  if (contexts.length === 0) await chrome.offscreen.createDocument({ url: "offscreen.html", reasons: ["BLOBS"], justification: "Maintain the authenticated native-messaging connection for claimed browser tabs." });
}

function send(message) {
  nativePort?.postMessage(message);
}

async function closeBrowserSession() {
  for (const tabId of new Set([...sessions.values()].map(({ tabId }) => tabId))) await chrome.debugger.detach({ tabId }).catch(() => {});
  sessions.clear();
  tabOwners.clear();
  frames.clear();
  await chrome.offscreen.closeDocument().catch(() => {});
}

function nativeConnected() {
  void chrome.alarms.clear(RECONNECT_ALARM);
  nativeAttempts = 0;
  nativeBackoff = NATIVE_BACKOFF_MIN_MS;
}

function connectNative() {
  if (nativePort || nativeTimer) return;
  const port = chrome.runtime.connectNative("com.zmerchant.agenthands");
  nativePort = port;
  let stable = false;
  const markStable = () => {
    if (stable) return;
    stable = true;
    clearTimeout(stableTimer);
    stableTimer = undefined;
    nativeConnected();
  };
  stableTimer = setTimeout(markStable, NATIVE_STABLE_MS);
  port.onMessage.addListener((message) => {
    markStable();
    void handle(message);
  });
  port.onDisconnect.addListener(() => {
    chrome.runtime.lastError?.message;
    if (nativePort !== port) return;
    nativePort = undefined;
    clearTimeout(stableTimer);
    stableTimer = undefined;
    nativeAttempts += 1;
    if (nativeAttempts >= MAX_NATIVE_ATTEMPTS) {
      void closeBrowserSession();
      chrome.alarms.create(RECONNECT_ALARM, { periodInMinutes: 1 });
      return;
    }
    if (nativeTimer) return;
    const delay = nativeBackoff;
    nativeBackoff = Math.min(nativeBackoff * 2, NATIVE_BACKOFF_MAX_MS);
    nativeTimer = setTimeout(() => {
      nativeTimer = undefined;
      connectNative();
    }, delay);
  });
}

async function listTabs() {
  const tabs = await chrome.tabs.query({});
  return tabs.filter((tab) => /^https?:/.test(tab.url ?? "")).map((tab) => ({ tabId: tab.id, title: tab.title ?? "", url: tab.url ?? "" }));
}

function forgetFrames(tabId) {
  for (const [frame, session] of frames) if (session.tabId === tabId) frames.delete(frame);
}

function noteActive(tabId, windowId) {
  const recent = (recentTabs.get(windowId) ?? []).filter((id) => id !== tabId);
  recentTabs.set(windowId, [...recent, tabId].slice(-RECENT_TABS));
}

function bridgedOwner(tabId) {
  return [...sessions.values()].find((session) => session.tabId === tabId && session.frames)?.controllerId;
}

async function giveBack(tabId, windowId, before) {
  const tab = await chrome.tabs.get(tabId);
  if (tab.windowId !== windowId) {
    if (before === NO_WINDOW) await chrome.windows.update(tab.windowId, { focused: false });
    else await chrome.windows.update(before, { focused: true });
    return;
  }
  const previous = (recentTabs.get(windowId) ?? []).findLast((id) => id !== tabId);
  if (tab.active && previous !== undefined) await chrome.tabs.update(previous, { active: true });
}

async function handle(message) {
  try {
    const controllerId = message.controllerId;
    if (typeof controllerId !== "string") throw new Error("Missing controller id.");
    if (message.kind === "control" && message.op === "listTabs") {
      send({ id: message.id, kind: "control", op: "listTabs", controllerId, ok: true, result: { tabs: await listTabs() } });
      return;
    }
    if (message.kind === "control" && message.op === "attach") {
      const tabId = Number(message.tabId);
      if (!Number.isInteger(tabId)) throw new Error("Invalid tab id.");
      const owner = tabOwners.get(tabId);
      if (owner && owner !== controllerId) throw new Error("Tab is already claimed by another controller.");
      const existing = [...sessions.entries()].find(([, session]) => session.tabId === tabId && session.controllerId === controllerId);
      if (existing) {
        send({ id: message.id, kind: "control", op: "attach", controllerId, ok: true, result: { sessionId: existing[0] } });
        return;
      }
      const sessionId = crypto.randomUUID();
      tabOwners.set(tabId, controllerId);
      try {
        await chrome.debugger.attach({ tabId }, "1.3");
      } catch (error) {
        if (!owner) tabOwners.delete(tabId);
        throw error;
      }
      if (tabOwners.get(tabId) !== controllerId) {
        await chrome.debugger.detach({ tabId }).catch(() => {});
        throw new Error("The controller left while its tab was being attached.");
      }
      sessions.set(sessionId, { tabId, controllerId, frames: message.frames === true });
      send({ id: message.id, kind: "control", op: "attach", controllerId, ok: true, result: { sessionId } });
      return;
    }
    if (message.kind === "control" && message.op === "createTarget") {
      const tab = await chrome.tabs.create({ url: String(message.url ?? "about:blank"), ...(message.background ? { active: false } : {}) });
      if (tab.id === undefined) throw new Error("Chrome did not provide a tab id.");
      if (message.background) tabOwners.set(tab.id, controllerId);
      send({ id: message.id, kind: "control", op: "createTarget", controllerId, ok: true, result: { targetId: String(tab.id) } });
      return;
    }
    if (message.kind === "control" && message.op === "closeTab") {
      const tabId = Number(message.tabId);
      if (tabOwners.get(tabId) !== controllerId) throw new Error("Only the controller that claimed a tab can close it.");
      await chrome.tabs.remove(tabId);
      send({ id: message.id, kind: "control", op: "closeTab", controllerId, ok: true, result: {} });
      return;
    }
    if (message.kind === "control" && message.op === "detach") {
      const session = sessions.get(message.sessionId);
      if (session?.controllerId !== controllerId) throw new Error("Unknown or detached browser session.");
      if (session) {
        sessions.delete(message.sessionId);
        if (![...sessions.values()].some(({ tabId }) => tabId === session.tabId)) {
          tabOwners.delete(session.tabId);
          forgetFrames(session.tabId);
          await chrome.debugger.detach({ tabId: session.tabId }).catch(() => {});
        }
      }
      send({ id: message.id, kind: "control", op: "detach", controllerId, ok: true, result: {} });
      return;
    }
    if (message.kind === "control" && message.op === "disconnect") {
      for (const [sessionId, session] of sessions) if (session.controllerId === controllerId) sessions.delete(sessionId);
      for (const [tabId, owner] of tabOwners) if (owner === controllerId) {
        tabOwners.delete(tabId);
        forgetFrames(tabId);
        await chrome.debugger.detach({ tabId }).catch(() => {});
      }
      return;
    }
    if (message.kind === "cdp") {
      const frame = frames.get(message.sessionId);
      const session = frame ?? sessions.get(message.sessionId);
      if (!session || session.controllerId !== controllerId) throw new Error("Unknown or detached browser session.");
      const target = { tabId: session.tabId, ...(frame ? { sessionId: message.sessionId } : {}) };
      const result = (await chrome.debugger.sendCommand(target, message.method, message.params ?? {})) ?? {};
      if (message.method === "Target.attachToTarget" && typeof result.sessionId === "string") sessions.set(result.sessionId, session);
      send({ id: message.id, kind: "cdp", controllerId, ok: true, result });
      return;
    }
    throw new Error("Unsupported host message.");
  } catch (error) {
    send({ id: message.id, kind: message.kind, op: message.op, controllerId: message.controllerId, ok: false, error: { code: -32000, message: error instanceof Error ? error.message : String(error) } });
  }
}

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== "agent-hands-offscreen") return;
  port.onMessage.addListener(() => void restored.then(connectNative));
  void restored.then(connectNative);
});

chrome.debugger.onEvent.addListener((source, method, params) => {
  for (const [sessionId, session] of sessions) {
    if (session.tabId !== source.tabId) continue;
    if (!session.frames) {
      send({ kind: "event", controllerId: session.controllerId, sessionId: params?.sessionId ?? sessionId, method, params });
      continue;
    }
    if (method === "Target.attachedToTarget") frames.set(params.sessionId, session);
    if (method === "Target.detachedFromTarget") frames.delete(params.sessionId);
    send({ kind: "event", controllerId: session.controllerId, sessionId: source.sessionId ?? sessionId, method, params });
  }
});

chrome.tabs.onActivated.addListener(({ tabId, windowId }) => noteActive(tabId, windowId));
chrome.tabs.onRemoved.addListener((tabId) => {
  tabOwners.delete(tabId);
  for (const [windowId, recent] of recentTabs) recentTabs.set(windowId, recent.filter((id) => id !== tabId));
});
chrome.windows.onRemoved.addListener((windowId) => recentTabs.delete(windowId));

// Chrome reports the focus change of a pop-up window before the pop-up itself,
// so the change is applied late enough for its opener to be looked up first.
chrome.windows.onFocusChanged.addListener((windowId) => setTimeout(() => { focusedWindow = windowId; }, FOCUS_MS));

chrome.webNavigation.onCreatedNavigationTarget.addListener(({ sourceTabId, tabId }) => {
  const controllerId = bridgedOwner(sourceTabId);
  if (!controllerId) return;
  const before = focusedWindow;
  tabOwners.set(tabId, controllerId);
  send({ kind: "opened", controllerId, tabId, openerTabId: sourceTabId });
  void chrome.tabs.get(sourceTabId).then(({ windowId }) => giveBack(tabId, windowId, before)).catch(() => {});
});

chrome.debugger.onDetach.addListener((source, reason) => {
  for (const [sessionId, session] of sessions) {
    if (session.tabId === source.tabId) {
      sessions.delete(sessionId);
      tabOwners.delete(session.tabId);
      forgetFrames(session.tabId);
      send({ kind: "detached", controllerId: session.controllerId, sessionId, tabId: session.tabId, params: { reason } });
    }
  }
});

void chrome.tabs.query({ active: true }).then((tabs) => tabs.forEach((tab) => noteActive(tab.id, tab.windowId)));
void chrome.windows.getAll().then((windows) => { focusedWindow = windows.find(({ focused }) => focused)?.id ?? NO_WINDOW; });

const restored = chrome.alarms.get(RECONNECT_ALARM).then((alarm) => {
  if (alarm) nativeAttempts = MAX_NATIVE_ATTEMPTS;
});

let reconnecting;

function reconnect() {
  reconnecting ??= restored.then(ensureOffscreen).then(connectNative).catch(() => {}).finally(() => {
    reconnecting = undefined;
  });
}

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === RECONNECT_ALARM) reconnect();
});

chrome.runtime.onStartup.addListener(reconnect);

reconnect();
