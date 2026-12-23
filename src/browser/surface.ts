// Browser Control surface: single "browser" action tool.

import { cut } from "../kernel/cut.js";
import type { SurfaceDescriptor, ToolDefinition, ToolResult, CallContext, SurfaceStatus, ContentBlock } from "../kernel/types.js";
import { discoverEndpoint } from "./cdp/discovery.js";
import { createCDPClient } from "./cdp/websocket.js";
import { createExtensionConnection } from "./cdp/extension.js";
import { hasNativeMessagingHostManifest } from "./cdp/manifest.js";
import { warnIfBrowserHostVersionDrift } from "./host-installer.js";
import type { CDPClient } from "./cdp/types.js";
import type { IdCounter } from "./element-refs.js";
import { TabBridge } from "./tab-bridge.js";
import { KeyedQueue } from "./keyed-queue.js";
import { readPage, renderSnapshot, showPage, takeSnapshot } from "./snapshot.js";
import { settle } from "./actions/settle.js";
import { storedResult, readResult, discardResult } from "./artifacts.js";
import { prepareSteps, renderSteps, runSteps, type Perform, type StepResult, type StepRun } from "./batch.js";
import { sanitizeError } from "../kernel/sanitize.js";
import { validateArgs } from "../kernel/validate.js";
import { checkName, HEADLESS_HINT, HeadlessBrowsers, parseHeadlessRef } from "./headless.js";
import {
  clickAction, typeAction, pressKeyAction, parseKey, closeTabAction, screenshotAction, navigateAction,
  evaluateAction, htmlAction, networkAction, rawAction,
  loadAllAction, helpAction,
} from "./actions/index.js";

const OUTPUT_BUDGET_BYTES = 38_000;
const MIN_TARGET_PREFIX_LENGTH = 8;
const HANDLE_RE = /^[a-f0-9-]{36}$/;

const USER_FIELDS: Record<string, Set<string>> = {
  help: new Set([]),
  start: new Set([]),
  tabs: new Set(["query", "offset"]),
  open: new Set(["ref_id", "url", "since", "lineno", "response_length"]),
  find: new Set(["ref_id", "pattern", "lineno", "response_length"]),
  click: new Set(["ref_id", "id", "selector", "x", "y", "observe"]),
  type: new Set(["ref_id", "id", "text", "observe"]),
  press_key: new Set(["ref_id", "id", "key", "observe"]),
  close: new Set(["ref_id"]),
  screenshot: new Set(["ref_id", "id", "selector"]),
  html: new Set(["ref_id", "id", "selector"]),
  navigate: new Set(["ref_id", "url"]),
  evaluate: new Set(["ref_id", "expression"]),
  network: new Set(["ref_id"]),
  load_all: new Set(["ref_id", "selector", "interval_ms", "observe"]),
  raw: new Set(["ref_id", "method", "params"]),
  read_result: new Set(["handle", "offset"]),
  discard_result: new Set(["handle"]),
  stop: new Set(["ref_id"]),
};

const HEADLESS_FIELDS: Record<string, Set<string>> = {
  start: new Set(["browser"]),
  tabs: new Set(["browser", "offset"]),
  open: new Set(["browser", "ref_id", "url", "since", "lineno", "response_length"]),
  find: new Set(["ref_id", "pattern", "lineno", "response_length"]),
  text: new Set(["ref_id", "ref", "selector"]),
  links: new Set(["ref_id", "ref", "selector"]),
  html: new Set(["ref_id", "ref", "selector"]),
  click: new Set(["ref_id", "ref", "selector", "x", "y", "observe"]),
  hover: new Set(["ref_id", "ref", "selector", "x", "y", "observe"]),
  type: new Set(["ref_id", "ref", "selector", "text", "observe"]),
  press_key: new Set(["ref_id", "ref", "selector", "key", "observe"]),
  select: new Set(["ref_id", "ref", "selector", "values", "observe"]),
  drag: new Set(["ref_id", "ref", "selector", "target", "observe"]),
  upload: new Set(["ref_id", "ref", "selector", "files", "observe"]),
  scroll: new Set(["ref_id", "ref", "to", "by"]),
  wait: new Set(["ref_id", "ref", "selector", "text", "url", "expression", "ms", "timeout_ms"]),
  dialog: new Set(["ref_id", "accept", "text", "observe"]),
  resize: new Set(["ref_id", "width", "height"]),
  screenshot: new Set(["ref_id", "ref", "selector", "full_page"]),
  navigate: new Set(["ref_id", "url"]),
  evaluate: new Set(["ref_id", "ref", "expression", "timeout_ms"]),
  console: new Set(["ref_id", "errors", "clear"]),
  network: new Set(["ref_id"]),
  close: new Set(["ref_id"]),
  stop: new Set(["browser"]),
};

const headless = new HeadlessBrowsers();

// Session state.
let rootCDP: CDPClient | null = null;
let extensionConnection: Awaited<ReturnType<typeof createExtensionConnection>> | null = null;
const bridges = new Map<string, TabBridge>(); // targetId -> TabBridge
const idCounters = new Map<string, IdCounter>();
const tabQueue = new KeyedQueue();

const MAX_REF_ID = 100;
const AUTO_EXTENSION_TIMEOUT_MS = 3_000;
const STOP_PENDING_MS = 2_000;

type RootConnection = { client: CDPClient; extensionConnection: Awaited<ReturnType<typeof createExtensionConnection>> | null };
type RootConnectionDeps = {
  hasManifest(): Promise<boolean>;
  connectExtension(timeoutMs: number, signal?: AbortSignal): ReturnType<typeof createExtensionConnection>;
  connectTcp(signal?: AbortSignal): Promise<CDPClient>;
};

const defaultRootConnectionDeps: RootConnectionDeps = {
  hasManifest: hasNativeMessagingHostManifest,
  connectExtension: createExtensionConnection,
  async connectTcp(signal) {
    return createCDPClient(await discoverEndpoint(), signal);
  },
};

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function selectRootConnection(
  mode: string | undefined,
  deps: RootConnectionDeps = defaultRootConnectionDeps,
  signal?: AbortSignal,
): Promise<RootConnection> {
  if (mode === "tcp") return { client: await deps.connectTcp(signal), extensionConnection: null };
  if (mode === "extension") {
    const connection = await deps.connectExtension(60_000, signal);
    return { client: connection.client, extensionConnection: connection };
  }
  if (mode !== undefined) throw new Error("AGENT_HANDS_BROWSER_TRANSPORT must be tcp or extension.");
  if (!await deps.hasManifest()) return { client: await deps.connectTcp(signal), extensionConnection: null };
  try {
    const connection = await deps.connectExtension(AUTO_EXTENSION_TIMEOUT_MS, signal);
    return { client: connection.client, extensionConnection: connection };
  } catch (extensionError) {
    signal?.throwIfAborted();
    try {
      return { client: await deps.connectTcp(signal), extensionConnection: null };
    } catch (tcpError) {
      throw new Error(`The Chrome extension did not connect: ${errorMessage(extensionError)} The remote-debugging fallback also failed: ${errorMessage(tcpError)}`, { cause: extensionError });
    }
  }
}

type PendingRoot = { controller: AbortController; work: Promise<CDPClient>; client: Promise<CDPClient> };
let pendingRoot: PendingRoot | null = null;

export async function ensureRoot(connect: (signal: AbortSignal) => Promise<RootConnection> = connectDefaultRoot): Promise<CDPClient> {
  if (rootCDP) return rootCDP;
  if (pendingRoot) return pendingRoot.client;
  const controller = new AbortController();
  const { signal } = controller;
  const work = connect(signal).then(async (connected) => {
    if (signal.aborted) {
      try {
        await connected.extensionConnection?.close();
      } finally {
        connected.client.close();
      }
      throw signal.reason;
    }
    adoptRoot(connected);
    if (connected.extensionConnection) await warnIfBrowserHostVersionDrift();
    return connected.client;
  });
  const stopped = new Promise<never>((_, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
  const pending: PendingRoot = { controller, work, client: Promise.race([work, stopped]) };
  pendingRoot = pending;
  try {
    return await pending.client;
  } finally {
    if (pendingRoot === pending) pendingRoot = null;
  }
}

async function connectDefaultRoot(signal: AbortSignal): Promise<RootConnection> {
  try {
    return await selectRootConnection(process.env.AGENT_HANDS_BROWSER_TRANSPORT, defaultRootConnectionDeps, signal);
  } catch (error) {
    if (signal.aborted) throw error;
    throw new Error(`${errorMessage(error)} ${HEADLESS_HINT}`, { cause: error });
  }
}

function adoptRoot({ client, extensionConnection: connection }: RootConnection): void {
  rootCDP = client;
  extensionConnection = connection;
  client.on("close", () => {
    void connection?.close();
    if (rootCDP !== client) return;
    rootCDP = null;
    extensionConnection = null;
    for (const b of bridges.values()) b.close();
    bridges.clear();
  });
}

export async function closeBrowsers(): Promise<void> {
  await Promise.all([closeBrowserConnection(), headless.closeAll()]);
}

export async function closeBrowserConnection(): Promise<void> {
  const cdp = rootCDP;
  const connection = extensionConnection;
  const pending = pendingRoot;
  pendingRoot = null;
  rootCDP = null;
  extensionConnection = null;
  for (const bridge of bridges.values()) bridge.close();
  bridges.clear();
  pending?.controller.abort(new Error("The browser connection was stopped while it was starting."));
  try {
    await connection?.close();
  } finally {
    cdp?.close();
    if (pending) await settledWithin(pending.work, STOP_PENDING_MS);
  }
}

async function settledWithin(work: Promise<unknown>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<void>((resolve) => { timer = setTimeout(resolve, ms); });
  await Promise.race([work.then(() => {}, () => {}), expired]);
  clearTimeout(timer);
}

async function getPages(cdp: CDPClient): Promise<Array<{ targetId: string; title: string; url: string }>> {
  const result = await cdp.send("Target.getTargets");
  const targets = (result.targetInfos as any[]) ?? [];
  const open = new Set(targets.map((t: any) => t.targetId));
  for (const targetId of idCounters.keys()) if (!open.has(targetId)) idCounters.delete(targetId);
  return targets
    .filter((t: any) => t.type === "page" && !t.url?.startsWith("chrome://"))
    .map((t: any) => ({ targetId: t.targetId, title: t.title ?? "", url: t.url ?? "" }));
}

const EXTENSION_TAB_ID = /^\d+$/;

export function computeRefId(targetId: string, allTargetIds: string[]): string {
  if (EXTENSION_TAB_ID.test(targetId)) return targetId;
  let len = MIN_TARGET_PREFIX_LENGTH;
  while (len < targetId.length) {
    const prefix = targetId.slice(0, len);
    if (allTargetIds.filter((id) => id.startsWith(prefix)).length === 1) break;
    len++;
  }
  return targetId.slice(0, len);
}

export function resolveTargetId(refId: string, pages: Array<{ targetId: string }>): string {
  const exact = pages.find((p) => p.targetId === refId);
  if (exact) return exact.targetId;
  const matches = pages.filter((p) => !EXTENSION_TAB_ID.test(p.targetId) && p.targetId.startsWith(refId));
  if (matches.length === 0) throw new Error(`No target matching prefix ${refId}. Call tabs to see open tabs.`);
  if (matches.length > 1) throw new Error(`Ambiguous prefix ${refId}. Use more characters.`);
  return matches[0].targetId;
}

const bridgeInflight = new Map<string, Promise<TabBridge>>();

async function ensureBridge(cdp: CDPClient, targetId: string): Promise<TabBridge> {
  const existing = bridges.get(targetId);
  if (existing && !existing.isClosed) {
    existing.resetIdle();
    return existing;
  }

  // If there's an in-flight creation for this target, wait for it.
  const inflight = bridgeInflight.get(targetId);
  if (inflight) return inflight;

  const creating = (async () => {
    const result = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
    const sessionId = result.sessionId as string;

    const ids = idCounters.get(targetId) ?? { next: 1 };
    idCounters.set(targetId, ids);
    const bridge = new TabBridge(targetId, sessionId, cdp, () => {
      // Only delete if this bridge is still the current one.
      if (bridges.get(targetId) === bridge) {
        bridges.delete(targetId);
      }
    }, ids, tabQueue);

    const destroyHandler = (params: Record<string, unknown>) => {
      if (params.targetId === targetId) {
        idCounters.delete(targetId);
        bridge.close();
      }
    };
    cdp.on("Target.targetDestroyed", destroyHandler);

    const detachHandler = (params: Record<string, unknown>, sid?: string) => {
      if (sid === sessionId || params.sessionId === sessionId) {
        bridge.close();
      }
    };
    cdp.on("Target.detachedFromTarget", detachHandler);

    // Register listener removal so close() cleans up regardless of reason.
    bridge.addCleanup(() => {
      cdp.off("Target.targetDestroyed", destroyHandler);
      cdp.off("Target.detachedFromTarget", detachHandler);
    });

    bridges.set(targetId, bridge);
    return bridge;
  })();

  bridgeInflight.set(targetId, creating);
  try {
    return await creating;
  } finally {
    bridgeInflight.delete(targetId);
  }
}

function validateAction(args: Record<string, unknown>, inHeadless: boolean): { action: string; fields: Record<string, unknown> } {
  const action = args.action as string;
  const own = inHeadless ? HEADLESS_FIELDS : USER_FIELDS;
  const other = inHeadless ? USER_FIELDS : HEADLESS_FIELDS;
  if (!Object.hasOwn(own, action ?? "")) {
    if (Object.hasOwn(other, action ?? "")) {
      throw new Error(inHeadless
        ? `unsupported: ${action} works only in the user's Chrome.`
        : `unsupported: ${action} works only in a headless browser. ${HEADLESS_HINT}`);
    }
    throw new Error(`Unknown action: ${action}. Valid: ${[...new Set([...Object.keys(USER_FIELDS), ...Object.keys(HEADLESS_FIELDS)])].join(", ")}`);
  }
  const allowed = own[action]!;
  const fields: Record<string, unknown> = {};
  const unknown: string[] = [];
  for (const [k, v] of Object.entries(args)) {
    if (k === "action") continue;
    if (!allowed.has(k)) {
      unknown.push(k);
    } else {
      fields[k] = v;
    }
  }
  if (unknown.length > 0) {
    const wrongId = inHeadless && unknown.includes("id") ? ' Headless pages use ref, such as "ref":"e12".'
      : !inHeadless && unknown.includes("ref") ? " In the user's Chrome use id, the number in [n]." : "";
    throw new Error(`unknown ${action} field(s): ${unknown.join(", ")}.${wrongId}`);
  }
  return { action, fields };
}

function requireRefId(fields: Record<string, unknown>, action: string): string {
  const refId = fields.ref_id;
  if (typeof refId !== "string" || !refId) {
    throw new Error(`${action} requires a ref_id returned by tabs; call tabs first.`);
  }
  return refId;
}

function fitTabs(all: Array<Record<string, unknown>>, from: unknown, more: Record<string, unknown> = {}): Record<string, unknown> {
  const offset = typeof from === "number" && Number.isFinite(from) && from >= 0 ? Math.floor(from) : 0;
  const tabs = all.slice(offset);
  const result: Record<string, unknown> = { offset, tabs, ...more };
  while (Buffer.byteLength(JSON.stringify(result), "utf8") > OUTPUT_BUDGET_BYTES && tabs.length > 0) {
    tabs.pop();
    result.truncated = true;
    result.omitted_tabs = all.length - offset - tabs.length;
    result.next_offset = offset + tabs.length;
  }
  return result;
}

async function handleHeadless(action: string, fields: Record<string, unknown>, signal?: AbortSignal): Promise<Record<string, unknown> | string> {
  const { browser, ref_id: refId } = fields as { browser?: string; ref_id?: string };
  if (browser !== undefined && refId !== undefined) throw new Error("Give browser or ref_id, not both: a ref_id already says which browser it is in.");
  checkName(browser ?? parseHeadlessRef(refId)!.name);
  if (browser === undefined) {
    if (action === "open" && fields.url) throw new Error("To open a url in this tab use navigate. To open another tab use open with browser and url.");
    return headless.run(action, refId!, fields, signal);
  }
  if (action === "start") return { result: `Nothing to start: a headless browser starts when you open a page in it, with {"action":"open","browser":"${browser}","url":"..."}.` };
  if (action === "tabs") return fitTabs(await headless.tabs(browser), fields.offset);
  if (action === "stop") {
    if (!headless.list().includes(browser)) throw new Error(`No headless browser named "${browser}" is open.`);
    await headless.close(browser);
    return { result: `Headless browser "${browser}" closed, with its tabs and cookies.` };
  }
  if (typeof fields.url !== "string" || !fields.url) throw new Error("open with browser requires a url.");
  return headless.open(browser, fields, signal);
}

async function handleSingleAction(
  args: Record<string, unknown>,
  signal?: AbortSignal
): Promise<Record<string, unknown> | string> {
  const inHeadless = args.browser !== undefined || parseHeadlessRef(args.ref_id) !== null;
  const { action, fields } = validateAction(args, inHeadless);
  if (inHeadless) return handleHeadless(action, fields, signal);

  // Actions that don't need CDP / ref_id.
  if (action === "help") return helpAction();

  if (action === "read_result") {
    const handle = fields.handle as string;
    if (!handle || !HANDLE_RE.test(handle)) throw new Error("handle must be a UUID.");
    const offset = (fields.offset as number) ?? 0;
    return readResult(handle, offset);
  }

  if (action === "discard_result") {
    const handle = fields.handle as string;
    if (!handle || !HANDLE_RE.test(handle)) throw new Error("handle must be a UUID.");
    await discardResult(handle);
    return { result: "ok" };
  }

  if (action === "start") {
    try {
      await ensureRoot();
      return { result: "Browser already attached." };
    } catch (e: unknown) {
      if (process.env.AGENT_HANDS_BROWSER_TRANSPORT === "extension") throw e;
      throw new Error(
        `Browser connection failed: ${e instanceof Error ? e.message : String(e)}. ` +
          "Reload the agent-hands extension and install its browser host, or start Chrome with --remote-debugging-port=9222."
      );
    }
  }

  if (action === "stop" && !fields.ref_id) {
    await closeBrowserConnection();
    return { result: "All tab bridges closed." };
  }

  // All remaining actions need CDP.
  const cdp = await ensureRoot();

  if (action === "tabs") {
    const pages = await getPages(cdp);
    const allIds = pages.map((p) => p.targetId);
    const query = fields.query as string | undefined;
    let filtered = pages;
    if (query) {
      const lower = query.toLowerCase();
      filtered = pages.filter(
        (p) => p.title.toLowerCase().includes(lower) || p.url.toLowerCase().includes(lower)
      );
    }
    const names = headless.list();
    return fitTabs(filtered.map((p) => ({
      ref_id: computeRefId(p.targetId, allIds),
      title: cut(p.title, 500),
      url: cut(p.url, 8000),
    })), fields.offset, names.length ? { headless_browsers: names } : {});
  }

  if (action === "stop") {
    const refId = fields.ref_id as string;
    const targetId = resolveTargetId(refId, await getPages(cdp));
    bridges.get(targetId)?.close();
    return { ref_id: refId, result: "Tab bridge closed." };
  }

  // Tab-scoped actions.
  const pages = await getPages(cdp);
  const allIds = pages.map((p) => p.targetId);

  if (action === "open" && fields.url && !fields.ref_id) {
    return openUserTab(cdp, fields.url as string, allIds, signal, (bridge, refId) => performInTab(cdp, bridge, refId, action, fields, signal));
  }

  const refId = requireRefId(fields, action);
  const targetId = resolveTargetId(refId, pages);
  const computedRefId = computeRefId(targetId, allIds);
  if (action === "press_key") {
    if (typeof fields.key !== "string" || !fields.key) throw new Error("press_key requires a key.");
    parseKey(fields.key);
  }
  const bridge = await ensureBridge(cdp, targetId);

  return bridge.enqueue(() => {
    signal?.throwIfAborted();
    return performInTab(cdp, bridge, computedRefId, action, fields, signal);
  });
}

async function openUserTab<T>(cdp: CDPClient, url: string, allIds: string[], signal: AbortSignal | undefined, work: (bridge: TabBridge, refId: string) => Promise<T>): Promise<T> {
  signal?.throwIfAborted();
  const targetId = (await cdp.send("Target.createTarget", { url })).targetId as string;
  const refId = computeRefId(targetId, [...allIds, targetId]);
  let handedOver = false;
  try {
    signal?.throwIfAborted();
    const bridge = await ensureBridge(cdp, targetId);
    return await bridge.enqueue(async () => {
      // Wait for load.
      await new Promise((r) => setTimeout(r, 1000));
      signal?.throwIfAborted();
      handedOver = true;
      return work(bridge, refId);
    });
  } catch (error) {
    if (handedOver) throw error;
    const closed = await cdp.send("Target.closeTarget", { targetId }).then(() => true, () => false);
    throw closed ? error : new Error(`${errorMessage(error)} The new tab ${refId} may still be open.`, { cause: error });
  }
}

async function performInTab(
  cdp: CDPClient,
  bridge: TabBridge,
  computedRefId: string,
  action: string,
  fields: Record<string, unknown>,
  signal?: AbortSignal
): Promise<Record<string, unknown> | string> {
  if (bridge.isClosed) throw new Error("The connection to this tab was closed before this ran.");
  if (fields.observe !== true) return actInTab(cdp, bridge, computedRefId, action, fields, signal);
  if (signal?.aborted) throw new Error("Request aborted.");
  const { history, elementRefs, sessionId } = bridge;
  if (!history.latest) history.add((await readPage(cdp, sessionId, elementRefs)).lines);
  const since = history.latest;
  const outcome = await actInTab(cdp, bridge, computedRefId, action, fields, signal) as Record<string, unknown>;
  try {
    const settled = await settle(cdp, sessionId, signal);
    const page = await readPage(cdp, sessionId, elementRefs);
    return renderSnapshot(showPage(computedRefId, page, { history, since, landed: { result: String(outcome.result), ...(settled ? {} : { settled: false }) } }));
  } catch (error) {
    return { ...outcome, changes: `The page could not be read afterwards: ${errorMessage(error)}` };
  }
}

async function actInTab(
  cdp: CDPClient,
  bridge: TabBridge,
  computedRefId: string,
  action: string,
  fields: Record<string, unknown>,
  signal?: AbortSignal
): Promise<Record<string, unknown> | string> {
  if (signal?.aborted) throw new Error("Request aborted.");
  switch (action) {
    case "open": {
      const snapshot = await takeSnapshot(cdp, bridge.sessionId, computedRefId, bridge.elementRefs, {
        history: bridge.history,
        since: fields.since as string | undefined,
        lineno: fields.lineno as number | undefined,
        responseLength: fields.response_length as string | undefined,
      });
      return renderSnapshot(snapshot);
    }
    case "find": {
      const snapshot = await takeSnapshot(cdp, bridge.sessionId, computedRefId, bridge.elementRefs, {
        history: bridge.history,
        pattern: fields.pattern as string,
        lineno: fields.lineno as number | undefined,
        responseLength: fields.response_length as string | undefined,
      });
      return renderSnapshot(snapshot);
    }
    case "click": {
      const result = await clickAction(cdp, bridge.sessionId, bridge.elementRefs, fields);
      return { ref_id: computedRefId, result };
    }
    case "type": {
      if (typeof fields.text !== "string" || !fields.text) throw new Error("type requires non-empty text.");
      const result = await typeAction(cdp, bridge.sessionId, bridge.elementRefs, fields);
      return { ref_id: computedRefId, result };
    }
    case "press_key": {
      const result = await pressKeyAction(cdp, bridge.sessionId, bridge.elementRefs, fields);
      return { ref_id: computedRefId, result };
    }
    case "screenshot": {
      return screenshotAction(cdp, bridge.sessionId, bridge.elementRefs, computedRefId, fields);
    }
    case "html": {
      const raw = await htmlAction(cdp, bridge.sessionId, bridge.elementRefs, fields);
      return { ref_id: computedRefId, ...await storedResult("html", raw) };
    }
    case "navigate": {
      const result = await navigateAction(cdp, bridge.sessionId, fields, signal);
      return { ref_id: computedRefId, result };
    }
    case "evaluate": {
      const raw = await evaluateAction(cdp, bridge.sessionId, fields);
      return { ref_id: computedRefId, ...await storedResult("value", raw) };
    }
    case "network": {
      const raw = await networkAction(cdp, bridge.sessionId);
      return { ref_id: computedRefId, ...await storedResult("network", raw) };
    }
    case "raw": {
      const raw = await rawAction(cdp, bridge.sessionId, fields);
      return { ref_id: computedRefId, ...await storedResult("raw", raw) };
    }
    case "load_all": {
      if (typeof fields.selector !== "string" || !fields.selector) throw new Error("load_all requires a selector.");
      const result = await loadAllAction(cdp, bridge.sessionId, fields, signal);
      return { ref_id: computedRefId, result };
    }
    case "close": {
      try {
        const result = await closeTabAction(cdp, bridge.sessionId, async () => (await getPages(cdp)).some((p) => p.targetId === bridge.targetId));
        return { ref_id: computedRefId, result };
      } finally {
        bridge.close();
      }
    }
    default:
      throw new Error(`Unhandled action: ${action}`);
  }
}

type BatchWork = (refId: string, perform: Perform, opened?: StepResult) => Promise<void>;

async function holdUserTab(refId: string | undefined, url: string, signal: AbortSignal | undefined, work: BatchWork): Promise<void> {
  const cdp = await ensureRoot();
  const pages = await getPages(cdp);
  const allIds = pages.map((p) => p.targetId);
  const run = (bridge: TabBridge, ref: string, opened?: StepResult) =>
    work(ref, (action, fields) => performInTab(cdp, bridge, ref, action, fields, signal), opened);
  if (refId === undefined) return openUserTab(cdp, url, allIds, signal, (bridge, ref) => run(bridge, ref, { result: `Opened ${cut(url, 300)}` }));
  const targetId = resolveTargetId(refId, pages);
  const bridge = await ensureBridge(cdp, targetId);
  return bridge.enqueue(() => run(bridge, computeRefId(targetId, allIds)));
}

async function handleBatch(args: Record<string, unknown>, schema: Record<string, unknown>, signal?: AbortSignal): Promise<{ text: string; failed: boolean }> {
  const { browser, ref_id: refId, continue_on_error: continueOnError } = args as { browser?: string; ref_id?: string; continue_on_error?: boolean };
  if (browser !== undefined && refId !== undefined) throw new Error("Give browser or ref_id, not both: a ref_id already says which browser it is in.");
  if (refId !== undefined && refId.length > MAX_REF_ID) throw new Error("That ref_id is too long to be one from tabs or open.");
  const headlessRef = parseHeadlessRef(refId);
  const inHeadless = browser !== undefined || headlessRef !== null;
  if (inHeadless) checkName(browser ?? headlessRef!.name);
  const steps = prepareSteps(args.steps as unknown[], refId !== undefined, (step) => {
    const wrong = validateArgs(step, schema);
    if (wrong) throw new Error(wrong);
    return validateAction(step, inHeadless);
  });

  const runs: StepRun[] = [];
  let tab = refId;
  let begun = false;
  const work: BatchWork = (ref, perform, opened) => {
    if (signal?.aborted) return Promise.resolve();
    tab = ref;
    begun = true;
    return runSteps(steps, perform, runs, { continueOnError: continueOnError === true, signal, opened });
  };
  const fields = steps[0].fields;
  const held = inHeadless
    ? headless.batch(refId !== undefined ? { refId } : { name: browser!, fields }, work, signal)
    : holdUserTab(refId, String(fields.url), signal, work);
  const outOfTime = await untilAborted(held.catch((error) => {
    if (begun || signal?.aborted) throw error;
    runs.push({ action: steps[0].action, result: sanitizeError(errorMessage(error)), failed: true });
  }), signal);
  const shown = [...runs];
  return {
    text: await renderSteps(tab, steps, shown, outOfTime, begun),
    failed: outOfTime || shown.some((run) => run.failed),
  };
}

async function untilAborted(work: Promise<void>, signal?: AbortSignal): Promise<boolean> {
  if (!signal) return work.then(() => false);
  let stop = () => {};
  const aborted = new Promise<boolean>((resolve) => {
    stop = () => resolve(true);
    signal.addEventListener("abort", stop, { once: true });
    if (signal.aborted) stop();
  });
  try {
    return await Promise.race([work.then(() => false), aborted]);
  } finally {
    signal.removeEventListener("abort", stop);
    work.catch(() => {});
  }
}

export function createBrowserSurface(): SurfaceDescriptor {
  const browserTool: ToolDefinition = {
    name: "browser",
    description:
      "Control the user's Chrome browser, with its real logins, or a private headless one for pages that need no login, such as testing a local app. " +
      "Send a JSON object with an \"action\" field. Call help for the full action list. Call tabs to see the user's open tabs and get ref_ids. " +
      "For headless, call open with a url and a browser name you choose, such as \"qa\".",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", description: "Action to perform." },
        browser: { type: "string", description: "Name of a private headless browser. Leave out for the user's Chrome." },
        ref_id: { type: "string" },
        url: { type: "string" },
        query: { type: "string" },
        pattern: { type: "string" },
        id: { type: "integer", description: "Element number in the user's Chrome." },
        ref: { type: "string", description: "Element ref in a headless browser, such as e12." },
        selector: { type: "string" },
        x: { type: "number" },
        y: { type: "number" },
        text: { type: "string" },
        key: { type: "string" },
        expression: { type: "string" },
        method: { type: "string" },
        params: { type: "object" },
        handle: { type: "string" },
        offset: { type: "integer" },
        since: { type: "string", description: "With open: a revision from an earlier read of this tab, to get only what changed after it." },
        observe: { type: "boolean", description: "With an action such as click or type: also return what changed on the page since it was last read." },
        lineno: { type: "integer" },
        response_length: { type: "string", enum: ["short", "medium", "long"] },
        interval_ms: { type: "integer" },
        values: { type: "array", items: { type: "string" } },
        files: { type: "array", items: { type: "string" } },
        target: { type: "string" },
        to: { type: "string", enum: ["top", "bottom"] },
        by: { type: "number" },
        ms: { type: "integer" },
        timeout_ms: { type: "integer" },
        width: { type: "integer" },
        height: { type: "integer" },
        accept: { type: "boolean" },
        errors: { type: "boolean" },
        clear: { type: "boolean" },
        full_page: { type: "boolean" },
      },
      required: ["action"],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
  };

  const batchTool: ToolDefinition = {
    name: "browser_batch",
    description:
      "Run up to 20 browser actions in one tab with one call, such as open, wait, evaluate and screenshot. " +
      "Steps are the browser tool's actions with the same fields, run in order; the first failure stops the rest. " +
      "Give ref_id for an open tab, or make the first step open with a url (with browser for a headless one). " +
      "In a batch, opening a url returns only the new ref_id; add an open step without a url to read the page. " +
      'A step with "as": "name" keeps its result, and later steps can use %{name}; in an expression it becomes a quoted string, so write no quotes around it.',
    inputSchema: {
      type: "object",
      properties: {
        ref_id: { type: "string", description: "The open tab to work in." },
        browser: { type: "string", description: "Name of a private headless browser, when the first step opens a url. Leave out for the user's Chrome." },
        steps: {
          type: "array",
          items: {
            type: "object",
            properties: {
              action: { type: "string", description: "A browser action that works in a tab." },
              as: { type: "string", description: "Keep this step's result under this name." },
            },
            required: ["action"],
          },
          minItems: 1,
          maxItems: 20,
        },
        continue_on_error: { type: "boolean", description: "Run the remaining steps after a failure. Default false." },
      },
      required: ["steps"],
      additionalProperties: false,
    },
    annotations: browserTool.annotations,
  };

  return {
    name: "browser",
    tools: [browserTool, batchTool],

    isAvailable() {
      return true; // Browser need not be attachable yet; start/discovery handle it.
    },

    async handle(
      toolName: string,
      args: Record<string, unknown>,
      ctx: CallContext
    ): Promise<ToolResult> {
      try {
        if (toolName === batchTool.name) {
          const { text, failed } = await handleBatch(args, browserTool.inputSchema, ctx.signal);
          return { content: [{ type: "text", text }], isError: failed, errorsCleaned: true };
        }
        const result = await handleSingleAction(args, ctx.signal);
        return {
          content: [{ type: "text", text: typeof result === "string" ? result : JSON.stringify(result) }],
          isError: false,
        };
      } catch (e: unknown) {
        const msg = e instanceof Error ? e.message : String(e);
        return {
          content: [{ type: "text", text: msg }],
          isError: true,
        };
      }
    },

    status() {
      return {
        attached: rootCDP != null,
        activeBridges: bridges.size,
        headlessBrowsers: headless.list(),
      };
    },
  };
}
