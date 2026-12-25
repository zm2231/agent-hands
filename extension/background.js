const sessions = new Map();
const tabOwners = new Map();
const frames = new Map();
const creating = new Set();
const turns = new Map();
const recentTabs = new Map();
const popupWindows = new Set();
const downloads = new Map();
const unshownTabs = new Map();
const notices = new Set();
let expectedDownloads = [];
let newDownloads = [];
let downloadsSeen = 0;
const NO_WINDOW = -1;
const NO_GROUP = -1;
const RECENT_TABS = 20;
const RECENT_FOCUS = 10;
const POPUP_FOCUS_MS = 1000;
const EXPANDED_MS = 250;
const DOWNLOAD_MATCH_MS = 10_000;
const DOWNLOAD_REPORT_MS = 1000;
const NOTICE = "agent-hands-";
const NOTICE_ICON = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
const GROUP = "agents";
const expandedAt = new Map();
let grouping = Promise.resolve();
let recentFocus = [];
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

function releaseAll() {
  const tabs = new Set([...tabOwners.keys(), ...[...sessions.values()].map(({ tabId }) => tabId)]);
  for (const claim of creating) claim.left = true;
  sessions.clear();
  for (const tabId of tabs) void release(tabId);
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
    releaseAll();
    clearTimeout(stableTimer);
    stableTimer = undefined;
    nativeAttempts += 1;
    if (nativeAttempts >= MAX_NATIVE_ATTEMPTS) {
      void chrome.offscreen.closeDocument().catch(() => {});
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

function inTurn(tabId, run) {
  const turn = (turns.get(tabId) ?? Promise.resolve()).then(run);
  const settled = turn.catch(() => {}).then(() => { if (turns.get(tabId) === settled) turns.delete(tabId); });
  turns.set(tabId, settled);
  return turn;
}

function clearNotice(tabId) {
  if (!notices.delete(tabId)) return;
  void chrome.notifications.clear(`${NOTICE}${tabId}`).catch(() => {});
}

function release(tabId) {
  clearNotice(tabId);
  tabOwners.delete(tabId);
  forgetFrames(tabId);
  return inTurn(tabId, () => chrome.debugger.detach({ tabId }).catch(() => {}));
}

async function attach(tabId, claim) {
  const existing = [...sessions].find(([, session]) => session.tabId === tabId);
  if (existing) return existing[0];
  if (tabOwners.get(tabId) !== claim) throw new Error("The tab is no longer claimed by this controller.");
  try {
    await chrome.debugger.attach({ tabId }, "1.3");
  } catch (error) {
    if (tabOwners.get(tabId) === claim && !claim.created) tabOwners.delete(tabId);
    throw error;
  }
  if (tabOwners.get(tabId) !== claim) {
    await chrome.debugger.detach({ tabId }).catch(() => {});
    throw new Error("The controller left while its tab was being attached.");
  }
  const sessionId = crypto.randomUUID();
  sessions.set(sessionId, { tabId, controllerId: claim.controllerId, frames: claim.frames });
  return sessionId;
}

function noteActive(tabId, windowId) {
  const recent = (recentTabs.get(windowId) ?? []).filter((id) => id !== tabId);
  recentTabs.set(windowId, [...recent, tabId].slice(-RECENT_TABS));
}

async function giveFocusBack(windowId) {
  const before = recentFocus.findLast((id) => id !== windowId) ?? NO_WINDOW;
  if (before === NO_WINDOW) await chrome.windows.update(windowId, { focused: false });
  else await chrome.windows.update(before, { focused: true });
}

async function giveBack(tabId, windowId, openedAt) {
  const tab = await chrome.tabs.get(tabId);
  if (tab.windowId !== windowId) {
    if (recentFocus.at(-1) === tab.windowId) return giveFocusBack(tab.windowId);
    popupWindows.add(tab.windowId);
    setTimeout(() => popupWindows.delete(tab.windowId), POPUP_FOCUS_MS);
    return;
  }
  const previous = (recentTabs.get(windowId) ?? []).findLast((id) => id !== tabId);
  if (tab.active && previous !== undefined) await chrome.tabs.update(previous, { active: true });
  await foldAgain(tab.groupId, windowId, openedAt);
}

// Chrome unfolds a group when a page in it opens a tab. One the user unfolded, or is working in, stays open.
async function foldAgain(groupId, windowId, openedAt) {
  if (!(Math.abs(openedAt - expandedAt.get(groupId)) < EXPANDED_MS)) return;
  const [shown] = await chrome.tabs.query({ active: true, windowId });
  if (shown?.groupId !== groupId) await chrome.tabGroups.update(groupId, { collapsed: true });
}

// Two tabs opened at once would otherwise each start a group.
function putInGroup(tabId) {
  grouping = grouping.then(async () => {
    const { windowId, groupId } = await chrome.tabs.get(tabId);
    if (groupId !== NO_GROUP) return;
    const [group] = await chrome.tabGroups.query({ title: GROUP, windowId });
    if (group) await chrome.tabs.group({ tabIds: tabId, groupId: group.id });
    else await chrome.tabGroups.update(await chrome.tabs.group({ tabIds: tabId, createProperties: { windowId } }), { title: GROUP, color: "grey", collapsed: true });
  }).catch(() => {});
  return grouping;
}

async function tellDownload(id) {
  const claim = downloads.get(id);
  const [item] = await chrome.downloads.search({ id });
  if (!claim || !item) return;
  const state = { complete: "done", interrupted: "failed" }[item.state] ?? "running";
  if (state !== "running") downloads.delete(id);
  send({ kind: "download", controllerId: claim.controllerId, tabId: claim.tabId, params: {
    id: String(id), name: item.filename.split(/[\\/]/).at(-1), url: item.finalUrl || item.url, state,
    ...(state === "done" ? { file: item.filename, bytes: item.fileSize } : {}),
    ...(state === "failed" ? { error: item.error ?? "interrupted" } : {}),
  } });
}

// Chrome names a download's tab and its file in separate events, in either order.
function matchDownloads() {
  const recent = ({ at }) => Date.now() - at < DOWNLOAD_MATCH_MS;
  expectedDownloads = expectedDownloads.filter(recent);
  newDownloads = newDownloads.filter(recent);
  for (const item of newDownloads) {
    const expected = expectedDownloads.find(({ url, at, after }) => (url === item.url || url === item.finalUrl) && Math.abs(at - item.at) < DOWNLOAD_REPORT_MS && item.order > after);
    if (!expected) continue;
    expectedDownloads = expectedDownloads.filter((other) => other !== expected);
    newDownloads = newDownloads.filter((other) => other !== item);
    downloads.set(item.id, expected);
    void tellDownload(item.id);
  }
}

function expectDownload(tabId, url, after = 0) {
  const claim = tabOwners.get(tabId);
  if (!claim?.frames) return;
  expectedDownloads.push({ tabId, controllerId: claim.controllerId, url, after, at: Date.now() });
  matchDownloads();
}

async function handle(message) {
  try {
    const controllerId = message.controllerId;
    if (typeof controllerId !== "string") throw new Error("Missing controller id.");
    if (message.kind === "control" && message.op === "listTabs") {
      send({ id: message.id, kind: "control", op: "listTabs", controllerId, ok: true, result: { tabs: await listTabs() } });
      return;
    }
    if (message.kind === "control" && message.op === "version") {
      send({ id: message.id, kind: "control", op: "version", controllerId, ok: true, result: { userAgent: navigator.userAgent } });
      return;
    }
    if (message.kind === "control" && message.op === "attach") {
      const tabId = Number(message.tabId);
      if (!Number.isInteger(tabId)) throw new Error("Invalid tab id.");
      const claim = tabOwners.get(tabId) ?? { controllerId, frames: message.frames === true };
      if (claim.controllerId !== controllerId) throw new Error("Tab is already claimed by another controller.");
      tabOwners.set(tabId, claim);
      const sessionId = await inTurn(tabId, () => attach(tabId, claim));
      send({ id: message.id, kind: "control", op: "attach", controllerId, ok: true, result: { sessionId } });
      return;
    }
    if (message.kind === "control" && message.op === "createTarget") {
      const claim = { controllerId, frames: true, created: true, left: false };
      creating.add(claim);
      const tab = await chrome.tabs.create({ url: String(message.url ?? "about:blank"), ...(message.background ? { active: false } : {}) }).finally(() => creating.delete(claim));
      if (tab.id === undefined) throw new Error("Chrome did not provide a tab id.");
      if (message.background) {
        if (tabOwners.has(tab.id)) throw new Error("Tab is already claimed by another controller.");
        if (claim.left) {
          await chrome.tabs.remove(tab.id);
          return;
        }
        tabOwners.set(tab.id, claim);
        if (message.group !== false) await putInGroup(tab.id);
      }
      send({ id: message.id, kind: "control", op: "createTarget", controllerId, ok: true, result: { targetId: String(tab.id) } });
      return;
    }
    if (message.kind === "control" && message.op === "closeTab") {
      const tabId = Number(message.tabId);
      if (tabOwners.get(tabId)?.controllerId !== controllerId) throw new Error("Only the controller that claimed a tab can close it.");
      await chrome.tabs.remove(tabId);
      send({ id: message.id, kind: "control", op: "closeTab", controllerId, ok: true, result: {} });
      return;
    }
    if (message.kind === "control" && message.op === "notify") {
      const tabId = Number(message.tabId);
      if (tabOwners.get(tabId)?.controllerId !== controllerId) throw new Error("Only the controller that claimed a tab can ask for the user there.");
      if (message.need === undefined) clearNotice(tabId);
      else {
        notices.add(tabId);
        await chrome.notifications.create(`${NOTICE}${tabId}`, { type: "basic", iconUrl: NOTICE_ICON, title: "An agent needs you", message: String(message.need), contextMessage: "Click to open the tab", requireInteraction: true });
      }
      send({ id: message.id, kind: "control", op: "notify", controllerId, ok: true, result: {} });
      return;
    }
    if (message.kind === "control" && message.op === "detach") {
      const session = sessions.get(message.sessionId);
      if (session?.controllerId !== controllerId) throw new Error("Unknown or detached browser session.");
      if (session) {
        sessions.delete(message.sessionId);
        if (![...sessions.values()].some(({ tabId }) => tabId === session.tabId)) await release(session.tabId);
      }
      send({ id: message.id, kind: "control", op: "detach", controllerId, ok: true, result: {} });
      return;
    }
    if (message.kind === "control" && message.op === "disconnect") {
      for (const [sessionId, session] of sessions) if (session.controllerId === controllerId) sessions.delete(sessionId);
      for (const claim of creating) if (claim.controllerId === controllerId) claim.left = true;
      await Promise.all([...tabOwners].filter(([, claim]) => claim.controllerId === controllerId).map(([tabId]) => release(tabId)));
      return;
    }
    if (message.kind === "cdp") {
      const frame = frames.get(message.sessionId);
      const session = frame ?? sessions.get(message.sessionId);
      if (!session || session.controllerId !== controllerId) throw new Error("Unknown or detached browser session.");
      const target = { tabId: session.tabId, ...(frame ? { sessionId: message.sessionId } : {}) };
      const result = (await chrome.debugger.sendCommand(target, message.method, message.params ?? {})) ?? {};
      if (message.method === "Target.attachToTarget" && typeof result.sessionId === "string") (session.frames ? frames : sessions).set(result.sessionId, session);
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

chrome.notifications.onClicked.addListener((id) => {
  if (!id.startsWith(NOTICE)) return;
  const tabId = Number(id.slice(NOTICE.length));
  notices.delete(tabId);
  void chrome.notifications.clear(id);
  void chrome.tabs.update(tabId, { active: true }).then(({ windowId }) => chrome.windows.update(windowId, { focused: true })).catch(() => {});
});

chrome.downloads.onCreated.addListener(({ id, url, finalUrl }) => {
  newDownloads.push({ id, url, finalUrl, order: ++downloadsSeen, at: Date.now() });
  matchDownloads();
});
chrome.downloads.onChanged.addListener(({ id, state }) => { if (state) void tellDownload(id); });

chrome.debugger.onEvent.addListener((source, method, params) => {
  if (method === "Page.downloadWillBegin") {
    const unshown = unshownTabs.get(source.tabId);
    expectDownload(unshown?.sourceTabId ?? source.tabId, params.url, unshown?.after);
    unshownTabs.delete(source.tabId);
  }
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
  clearNotice(tabId);
  const unshown = unshownTabs.get(tabId);
  // Chrome closes a tab that was opened only to download, before it shows a page.
  if (unshown) expectDownload(unshown.sourceTabId, unshown.url, unshown.after);
  unshownTabs.delete(tabId);
  for (const [windowId, recent] of recentTabs) recentTabs.set(windowId, recent.filter((id) => id !== tabId));
});
chrome.tabGroups.onUpdated.addListener(({ id, collapsed }) => {
  if (collapsed) expandedAt.delete(id);
  else if (!expandedAt.has(id)) expandedAt.set(id, Date.now());
});
chrome.tabGroups.onRemoved.addListener(({ id }) => expandedAt.delete(id));
chrome.windows.onRemoved.addListener((windowId) => recentTabs.delete(windowId));

chrome.windows.onFocusChanged.addListener((windowId) => {
  recentFocus = [...recentFocus, windowId].slice(-RECENT_FOCUS);
  if (popupWindows.delete(windowId)) void giveFocusBack(windowId).catch(() => {});
});

chrome.webNavigation.onCreatedNavigationTarget.addListener(({ sourceTabId, tabId, url }) => {
  const opener = tabOwners.get(sourceTabId);
  if (!opener?.frames) return;
  unshownTabs.set(tabId, { sourceTabId, url, after: downloadsSeen });
  if (!tabOwners.has(tabId)) {
    const { controllerId } = opener;
    tabOwners.set(tabId, { controllerId, frames: true });
    send({ kind: "opened", controllerId, tabId, openerTabId: sourceTabId });
  }
  const openedAt = Date.now();
  void chrome.tabs.get(sourceTabId).then(({ windowId }) => giveBack(tabId, windowId, openedAt)).catch(() => {});
});

chrome.webNavigation.onCommitted.addListener(({ tabId, frameId }) => {
  if (frameId === 0) unshownTabs.delete(tabId);
});

chrome.debugger.onDetach.addListener((source, reason) => {
  for (const [sessionId, session] of sessions) {
    if (session.tabId === source.tabId) {
      sessions.delete(sessionId);
      tabOwners.delete(session.tabId);
      forgetFrames(session.tabId);
      clearNotice(session.tabId);
      send({ kind: "detached", controllerId: session.controllerId, sessionId, tabId: session.tabId, params: { reason } });
    }
  }
});

void chrome.notifications.getAll().then((shown) => Object.keys(shown).filter((id) => id.startsWith(NOTICE)).forEach((id) => chrome.notifications.clear(id)));
void chrome.tabs.query({ active: true }).then((tabs) => tabs.forEach((tab) => noteActive(tab.id, tab.windowId)));
void chrome.windows.getAll().then((windows) => { recentFocus = [windows.find(({ focused }) => focused)?.id ?? NO_WINDOW, ...recentFocus]; });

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
