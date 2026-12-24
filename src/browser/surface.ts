// Browser Control surface: single "browser" action tool.

import { cut } from "../kernel/cut.js";
import type { SurfaceDescriptor, ToolDefinition, ToolResult, CallContext, SurfaceStatus, ContentBlock } from "../kernel/types.js";
import { Bridge } from "./cdp/bridge.js";
import { connectDebugPort } from "./cdp/debug-port.js";
import { discoverEndpoint } from "./cdp/discovery.js";
import { connectExtension, type Channel } from "./cdp/extension.js";
import { hasNativeMessagingHostManifest } from "./cdp/manifest.js";
import { warnIfBrowserHostVersionDrift } from "./host-installer.js";
import { readResult, discardResult } from "./artifacts.js";
import { prepareSteps, renderSteps, runSteps, type Fields, type FieldTypes, type Perform, type StepResult, type StepRun } from "./batch.js";
import { sanitizeError } from "../kernel/sanitize.js";
import { validateArgs } from "../kernel/validate.js";
import { checkName, HEADLESS_HINT, HeadlessBrowsers, parseHeadlessRef } from "./headless.js";
import { checkFilm } from "./film.js";
import { helpAction } from "./help.js";
import { checkNaming, checkPause, checkScreenshot, checkWait, NAMING } from "./naming.js";
import { parseKey } from "./keys.js";
import { Runs, type Answer } from "./runs.js";
import { offerWindow, runNotifyCommand } from "./tell-user.js";
import { UserChrome } from "./user-chrome.js";
import { checkSavable, listWorkflows, loadWorkflow, parseWorkflow } from "./workflow-file.js";

const OUTPUT_BUDGET_BYTES = 38_000;
const BLANK = "about:blank";
const HANDLE_RE = /^[a-f0-9-]{36}$/;

const ELEMENT = ["ref", "selector", ...NAMING];
const TAB_FIELDS: Record<string, Set<string>> = {
  open: new Set(["ref_id", "url", "since", "lineno", "response_length"]),
  find: new Set(["ref_id", "pattern", "lineno", "response_length"]),
  text: new Set(["ref_id", ...ELEMENT]),
  links: new Set(["ref_id", ...ELEMENT]),
  html: new Set(["ref_id", ...ELEMENT]),
  click: new Set(["ref_id", ...ELEMENT, "x", "y", "observe"]),
  hover: new Set(["ref_id", ...ELEMENT, "x", "y", "observe"]),
  type: new Set(["ref_id", ...ELEMENT, "text", "observe"]),
  press_key: new Set(["ref_id", ...ELEMENT, "key", "observe"]),
  select: new Set(["ref_id", ...ELEMENT, "values", "observe"]),
  drag: new Set(["ref_id", ...ELEMENT, "target", "observe"]),
  upload: new Set(["ref_id", ...ELEMENT, "files", "observe"]),
  scroll: new Set(["ref_id", ...ELEMENT, "to", "by"]),
  pause: new Set(["ref_id", "need", ...ELEMENT, "text", "url", "expression", "timeout_ms"]),
  wait: new Set(["ref_id", ...ELEMENT, "text", "url", "expression", "ms", "timeout_ms"]),
  dialog: new Set(["ref_id", "accept", "text", "observe"]),
  resize: new Set(["ref_id", "width", "height"]),
  emulate: new Set(["ref_id", "device", "network", "cpu"]),
  screenshot: new Set(["ref_id", ...ELEMENT, "full_page", "compare", "max_changed"]),
  layout: new Set(["ref_id", ...ELEMENT, "strict"]),
  accessibility: new Set(["ref_id", ...ELEMENT, "strict"]),
  speed: new Set(["ref_id", "strict"]),
  film: new Set(["ref_id", ...ELEMENT, "ms", "frames"]),
  navigate: new Set(["ref_id", "url", "observe"]),
  evaluate: new Set(["ref_id", ...ELEMENT, "expression", "timeout_ms"]),
  console: new Set(["ref_id", "errors", "clear"]),
  downloads: new Set(["ref_id", "download"]),
  network: new Set(["ref_id", "request", "filter", "failed", "clear", "secrets"]),
  load_all: new Set(["ref_id", "selector", ...NAMING, "interval_ms", "observe"]),
  raw: new Set(["ref_id", "method", "params"]),
  close: new Set(["ref_id"]),
  script: new Set(["ref_id", "file", "args", "until_line", "timeout_ms"]),
};

const USER_FIELDS: Record<string, Set<string>> = {
  ...TAB_FIELDS,
  help: new Set([]),
  start: new Set([]),
  workflows: new Set([]),
  tabs: new Set(["query", "offset"]),
  read_result: new Set(["handle", "offset"]),
  discard_result: new Set(["handle"]),
  stop: new Set(["ref_id"]),
};

const HEADLESS_FIELDS: Record<string, Set<string>> = {
  ...TAB_FIELDS,
  help: new Set(["browser"]),
  start: new Set(["browser"]),
  workflows: new Set(["browser"]),
  tabs: new Set(["browser", "offset"]),
  open: new Set([...TAB_FIELDS.open, "browser"]),
  stop: new Set(["browser"]),
};

const BY_REF = 'Elements are named by ref now, such as "ref":"e12", from open or find.';
const BY_PIXELS = 'scroll takes "to":"top" or "bottom", or "by" with a number of pixels.';
const REPLACED = { id: BY_REF, element_id: BY_REF, code: "Pass the script as expression.", script: "Pass the script as expression.", direction: BY_PIXELS, amount: BY_PIXELS, delta_y: BY_PIXELS };

const headless = new HeadlessBrowsers();

let userChrome: UserChrome | null = null;

const MAX_REF_ID = 100;
const EXTENSION_TIMEOUT_MS = 60_000;
const AUTO_EXTENSION_TIMEOUT_MS = 3_000;
const STOP_PENDING_MS = 2_000;

type ChannelDeps = {
  hasManifest(): Promise<boolean>;
  connectExtension(timeoutMs: number, signal?: AbortSignal): Promise<Channel>;
  connectTcp(signal?: AbortSignal): Promise<Channel>;
};

const defaultChannelDeps: ChannelDeps = {
  hasManifest: hasNativeMessagingHostManifest,
  async connectExtension(timeoutMs, signal) {
    const channel = await connectExtension(timeoutMs, signal);
    await warnIfBrowserHostVersionDrift();
    return channel;
  },
  async connectTcp(signal) {
    return connectDebugPort(await discoverEndpoint(), signal);
  },
};

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function selectChannel(mode: string | undefined, deps: ChannelDeps = defaultChannelDeps, signal?: AbortSignal): Promise<Channel> {
  if (mode === "tcp") return deps.connectTcp(signal);
  if (mode === "extension") return deps.connectExtension(EXTENSION_TIMEOUT_MS, signal);
  if (mode !== undefined) throw new Error("AGENT_HANDS_BROWSER_TRANSPORT must be tcp or extension.");
  if (!await deps.hasManifest()) return deps.connectTcp(signal);
  try {
    return await deps.connectExtension(AUTO_EXTENSION_TIMEOUT_MS, signal);
  } catch (extensionError) {
    signal?.throwIfAborted();
    try {
      return await deps.connectTcp(signal);
    } catch (tcpError) {
      throw new Error(`The Chrome extension did not connect: ${errorMessage(extensionError)} The remote-debugging fallback also failed: ${errorMessage(tcpError)}`, { cause: extensionError });
    }
  }
}

type PendingChrome = { controller: AbortController; work: Promise<UserChrome>; chrome: Promise<UserChrome> };
let pendingChrome: PendingChrome | null = null;

export async function ensureUserChrome(connect: (signal: AbortSignal) => Promise<Channel> = connectDefaultChannel): Promise<UserChrome> {
  if (userChrome) return userChrome;
  if (pendingChrome) return pendingChrome.chrome;
  const controller = new AbortController();
  const { signal } = controller;
  const work = connect(signal).then(async (channel) => {
    const close = () => void channel.close();
    signal.addEventListener("abort", close, { once: true });
    if (signal.aborted) close();
    const chrome: UserChrome = await UserChrome.connect(await Bridge.over(channel), {
      disconnected: () => { if (userChrome === chrome) userChrome = null; },
    });
    if (signal.aborted) {
      await chrome.close();
      throw signal.reason;
    }
    signal.removeEventListener("abort", close);
    userChrome = chrome;
    return chrome;
  });
  const stopped = new Promise<never>((_, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
  const pending: PendingChrome = { controller, work, chrome: Promise.race([work, stopped]) };
  pendingChrome = pending;
  try {
    return await pending.chrome;
  } finally {
    if (pendingChrome === pending) pendingChrome = null;
  }
}

async function connectDefaultChannel(signal: AbortSignal): Promise<Channel> {
  try {
    return await selectChannel(process.env.AGENT_HANDS_BROWSER_TRANSPORT, defaultChannelDeps, signal);
  } catch (error) {
    if (signal.aborted) throw error;
    throw new Error(`${errorMessage(error)} ${HEADLESS_HINT}`, { cause: error });
  }
}

export async function closeBrowsers(): Promise<void> {
  await Promise.all([closeBrowserConnection(), headless.closeAll()]);
}

export async function closeBrowserConnection(): Promise<void> {
  const chrome = userChrome;
  const pending = pendingChrome;
  pendingChrome = null;
  userChrome = null;
  pending?.controller.abort(new Error("The browser connection was stopped while it was starting."));
  await chrome?.close();
  if (pending) await settledWithin(pending.work, STOP_PENDING_MS);
}

async function settledWithin(work: Promise<unknown>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<void>((resolve) => { timer = setTimeout(resolve, ms); });
  await Promise.race([work.then(() => {}, () => {}), expired]);
  clearTimeout(timer);
}

function tabNumber(refId: string): number {
  if (!/^\d+$/.test(refId)) throw new Error(`No tab ${cut(refId, MAX_REF_ID)}. Call tabs to see open tabs.`);
  return Number(refId);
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
    const instead = unknown.includes("id") ? `${REPLACED.id} ` : "";
    const taken = [...allowed].map((field) => field === "ref_id" ? "ref_id (from tabs or open)" : field);
    throw new Error(`unknown ${action} field(s): ${unknown.join(", ")}. ${instead}${action} takes ${taken.join(", ") || "no fields"}.`);
  }
  checkNaming(fields);
  if (action === "wait" || action === "pause") checkWait(fields);
  if (action === "pause") checkPause(fields);
  if (action === "screenshot") checkScreenshot(fields);
  if (action === "film") checkFilm(fields);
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
  if (action === "script") throw new Error('script works as a step of browser_batch: {"browser":"qa","steps":[{"action":"script","file":"check.mjs"}]}, or {"browser":"qa","workflow":"check.mjs"}.');
  if (action === "help") return helpAction();
  if (action === "workflows") return listWorkflows() as unknown as Record<string, unknown>;
  if (inHeadless) return handleHeadless(action, fields, signal);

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
      await ensureUserChrome();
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
    return { result: "Let go of every tab. They stay open." };
  }

  const chrome = await ensureUserChrome();

  if (action === "tabs") {
    const query = (fields.query as string | undefined)?.toLowerCase();
    const tabs = (await chrome.list()).filter(({ title, url }) => !query || title.toLowerCase().includes(query) || url.toLowerCase().includes(query));
    const names = headless.list();
    return fitTabs(tabs.map(({ tabId, title, url }) => ({ ref_id: String(tabId), title: cut(title, 500), url: cut(url, 8000) })), fields.offset, names.length ? { headless_browsers: names } : {});
  }

  if (action === "stop") {
    const refId = fields.ref_id as string;
    await chrome.release(tabNumber(refId));
    return { ref_id: refId, result: "Let go of the tab. It stays open." };
  }

  if (action === "open" && fields.url && !fields.ref_id) {
    return chrome.open(fields.url as string, signal, (_, tab, landed) => chrome.actions.page(tab, fields, undefined, landed));
  }

  const tabId = tabNumber(requireRefId(fields, action));
  if (action === "open" && fields.url) throw new Error("To open a url in this tab use navigate. To open another tab use open with a url and no ref_id.");
  if (action === "press_key") {
    if (typeof fields.key !== "string" || !fields.key) throw new Error("press_key requires a key.");
    parseKey(fields.key);
  }
  return chrome.run(tabId, action, fields, signal);
}

type BatchWork = (refId: string, perform: Perform, opened?: StepResult) => Promise<void>;

async function holdUserTab(refId: string | undefined, url: string, signal: AbortSignal | undefined, work: BatchWork): Promise<void> {
  const chrome = await ensureUserChrome();
  const run = (tabId: number, tab: string, opened?: StepResult) =>
    work(String(tabId), (action, fields) => chrome.perform(tabId, tab, action, fields, signal), opened);
  if (refId === undefined) return chrome.open(url, signal, async (tabId, tab, landed) => run(tabId, tab, await chrome.actions.landed(landed, `Opened ${cut(url, 300)}`)));
  const tabId = tabNumber(refId);
  return chrome.hold(tabId, (tab) => run(tabId, tab));
}

const RUN_FIELDS = ["workflow", "run", "inputs", "secret", "cases", "until", "save_as", "description", "continue", "from", "allow_submits", "stop"];
let runs: Runs | undefined;

export function browserFields(): { schema: Record<string, unknown>; types: FieldTypes } {
  const schema = createBrowserSurface().tools.find(({ name }) => name === "browser")!.inputSchema as Record<string, unknown>;
  return { schema, types: Object.fromEntries(Object.entries(schema.properties as Record<string, { type?: string }>).map(([name, { type }]) => [name, type ?? ""])) };
}

export function checkStep(step: Fields, schema: Record<string, unknown>, inHeadless: boolean): { action: string; fields: Fields } {
  const wrong = validateArgs(step, schema, REPLACED);
  if (wrong) throw new Error(wrong);
  return validateAction(step, inHeadless);
}

function runsFor(schema: Record<string, unknown>): Runs {
  return runs ??= new Runs({
    checkerFor(refId, browser) {
      if (refId !== undefined && refId.length > MAX_REF_ID) throw new Error("That ref_id is too long to be one from tabs or open.");
      const headlessRef = parseHeadlessRef(refId);
      const inHeadless = browser !== undefined || headlessRef !== null;
      if (inHeadless) checkName(browser ?? headlessRef!.name);
      return (step) => checkStep(step, schema, inHeadless);
    },
    async hold({ refId, browser, url, ownTab }, work, signal) {
      if (browser !== undefined && url === undefined && !ownTab && headless.list().includes(browser)) refId = (await headless.tabs(browser)).at(-1)?.ref_id as string | undefined;
      if (browser !== undefined || parseHeadlessRef(refId)) return headless.batch(refId !== undefined ? { refId } : { name: browser!, fields: { url: url ?? BLANK } }, work, signal);
      return holdUserTab(refId, url ?? BLANK, signal, work);
    },
    close: (refId) => parseHeadlessRef(refId) ? headless.run("close", refId, {}) : ensureUserChrome().then((chrome) => chrome.run(tabNumber(refId), "close", {})),
    async tellUser(refId, need) {
      if (parseHeadlessRef(refId)) return offerWindow(headless, refId, need);
      const [clear, sent] = await Promise.all([ensureUserChrome().then((chrome) => chrome.tellUser(tabNumber(refId), need)).catch(() => undefined), runNotifyCommand(need)]);
      return { told: clear !== undefined || sent, clear: clear ?? (() => {}) };
    },
  }, browserFields().types);
}

async function handleRun(args: Record<string, unknown>, schema: Record<string, unknown>, signal?: AbortSignal): Promise<{ text: string; failed: boolean }> {
  const all = runsFor(schema);
  const { ref_id: refId, browser, steps, workflow: name, run: id, inputs = {}, cases, until, from, allow_submits: allowSubmits, save_as: saveAs } = args as {
    ref_id?: string; browser?: string; steps?: Fields[]; workflow?: string; run?: string; inputs?: Fields; cases?: Fields[]; until?: string; from?: number; allow_submits?: boolean; save_as?: string;
  };
  const refuse = (fields: string[], why: string) => {
    const given = fields.filter((field) => args[field] !== undefined);
    if (given.length > 0) throw new Error(`${given.join(", ")}: ${why}`);
  };
  if (args.continue_on_error) throw new Error("continue_on_error works only in a plain batch.");
  if (id !== undefined) {
    refuse(["steps", "workflow", "inputs", "secret", "cases", "save_as", "description", "ref_id", "browser"], "not with run, which already has them.");
    const run = all.find(id);
    if (args.stop === true) run.stop();
    else if (args.continue === true || from !== undefined) run.continue({ from, until, allowSubmits });
    else refuse(["until", "allow_submits"], "add \"continue\":true to go on.");
    return finished(all.wait(run, signal, args.continue !== true && from === undefined));
  }
  refuse(["continue", "from", "stop"], "give the run they are for in run.");
  if ((steps === undefined) === (name === undefined)) throw new Error("Give steps, or the name of a saved workflow in workflow.");
  if (browser !== undefined && refId !== undefined) throw new Error("Give browser or ref_id, not both: a ref_id already says which browser it is in.");
  if (cases !== undefined) refuse(["ref_id", "until", "save_as"], "not with cases, where each case opens its own tab.");
  if (name !== undefined) refuse(["save_as", "secret", "description"], "only when saving steps.");
  const secret = new Set((args.secret as string[] | undefined) ?? []);
  const inputNames = [...new Set([...Object.keys(inputs), ...(cases ?? []).flatMap((given) => Object.keys(given ?? {}))])];
  const workflow = name !== undefined ? loadWorkflow(name) : parseWorkflow({
    name: saveAs ?? "steps", description: args.description, steps, inputs: inputNames.map((input) => secret.has(input) ? { name: input, secret: true } : input),
  }, "steps");
  const saveTo = saveAs === undefined ? undefined : checkSavable(saveAs, workflow.steps);
  const start = { workflow, refId, browser, until, allowSubmits: allowSubmits === true, saveTo };
  return finished(all.wait(cases === undefined ? all.begin({ ...start, given: inputs }) : all.beginCases(start, cases, inputs), signal));
}

async function finished(answer: Promise<Answer>): Promise<{ text: string; failed: boolean }> {
  const { text, state } = await answer;
  return { text, failed: state === "failed" };
}

async function handleBatch(args: Record<string, unknown>, schema: Record<string, unknown>, signal?: AbortSignal): Promise<{ text: string; failed: boolean }> {
  if (RUN_FIELDS.some((field) => args[field] !== undefined) || (args.steps as Fields[] | undefined)?.some?.((step) => step?.submits !== undefined || step?.action === "script" || step?.action === "pause")) return handleRun(args, schema, signal);
  if (args.steps === undefined) throw new Error("Missing required argument: steps, or workflow with the name of a saved one.");
  const { browser, ref_id: refId, continue_on_error: continueOnError } = args as { browser?: string; ref_id?: string; continue_on_error?: boolean };
  if (browser !== undefined && refId !== undefined) throw new Error("Give browser or ref_id, not both: a ref_id already says which browser it is in.");
  if (refId !== undefined && refId.length > MAX_REF_ID) throw new Error("That ref_id is too long to be one from tabs or open.");
  const headlessRef = parseHeadlessRef(refId);
  const inHeadless = browser !== undefined || headlessRef !== null;
  if (inHeadless) checkName(browser ?? headlessRef!.name);
  const steps = prepareSteps(args.steps as unknown[], refId !== undefined, (step) => checkStep(step, schema, inHeadless));

  const runs: StepRun[] = [];
  let tab = refId;
  let begun = false;
  const work: BatchWork = (ref, perform, opened) => {
    if (signal?.aborted) return Promise.resolve();
    tab = ref;
    begun = true;
    return runSteps(steps, perform, runs, { continueOnError: continueOnError === true, signal, opened }).then(() => {});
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
        ref: { type: "string", description: "Element ref from open or find, such as e12." },
        selector: { type: "string" },
        role: { type: "string", description: "Names an element by its role, such as button, usually with name." },
        name: { type: "string", description: "With role: the element's visible or accessible name, or part of it." },
        label: { type: "string", description: "Names a field by its label, or part of it." },
        test_id: { type: "string", description: "Names an element by data-testid." },
        exact: { type: "boolean", description: "With name or label: match the whole text and its case." },
        x: { type: "number" },
        y: { type: "number" },
        text: { type: "string" },
        key: { type: "string" },
        expression: { type: "string" },
        need: { type: "string", description: "With pause: what the user should do, such as Sign in to GitHub. They read it in a notification." },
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
        file: { type: "string", description: "With script: a .mjs, .js, .ts or .py file, or a Playwright test." },
        args: { type: "array", items: { type: "string" }, description: "With script: its arguments." },
        until_line: { type: "integer", description: "With script: stop before this line and leave the tab as it is." },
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
        request: { type: "string", description: "With network: a request from the list, such as r12, to get its headers and body." },
        download: { type: "string", description: "With downloads: one id from the list, to wait up to 30 seconds for it." },
        filter: { type: "string", description: "With network: only requests whose URL contains this." },
        failed: { type: "boolean", description: "With network: only requests that failed or were answered with an error." },
        secrets: { type: "boolean", description: "With network and request: show cookies and tokens in the headers." },
        full_page: { type: "boolean" },
        compare: { type: "string", description: "With screenshot: an earlier .png screenshot, to get what changed since." },
        device: { type: "string", description: "With emulate: a phone or tablet by name, such as iPhone 15 or Pixel 8 landscape, or none." },
        network: { type: "string", enum: ["3g", "slow 4g", "fast 4g", "offline", "none"], description: "With emulate." },
        cpu: { type: "number", description: "With emulate: how many times slower the processor is, 1 to 20." },
        frames: { type: "integer", description: "With film: how many pictures, 2 to 12." },
        strict: { type: "boolean", description: "With layout, accessibility or speed: fail when there is a problem." },
        max_changed: { type: "number", description: "With compare: fail when more than this percentage changed." },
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
    replaced: REPLACED,
  };

  const batchTool: ToolDefinition = {
    name: "browser_batch",
    description:
      "Run up to 20 browser actions in one tab with one call, such as open, wait, evaluate and screenshot. " +
      "Steps are the browser tool's actions with the same fields, run in order; the first failure stops the rest. " +
      "Give ref_id for an open tab, or make the first step open with a url (with browser for a headless one). " +
      "In a batch, opening a url returns only the new ref_id; add an open step without a url to read the page. " +
      'A step with "as": "name" keeps its result, and later steps can use %{name}; in an expression it becomes a quoted string, so write no quotes around it. ' +
      "Save steps that work with save_as and run them again with workflow; the browser tool's workflows action lists them.",
    inputSchema: {
      type: "object",
      properties: {
        ref_id: { type: "string", description: "The open tab to work in." },
        browser: { type: "string", description: "Name of a private headless browser, when the first step opens a url. Leave out for the user's Chrome." },
        workflow: { type: "string", description: "Instead of steps: the name of a saved workflow, the path of its .json file, or a script file to run in the tab." },
        inputs: { type: "object", description: "Values for %{name} in the steps." },
        cases: { type: "array", items: { type: "object" }, description: "Run once for each of these sets of inputs, such as [{\"width\":390},{\"width\":1280}], each in its own tab." },
        until: { type: "string", description: "Stop after this step, given by number or its \"as\" name, and leave the tab open. For a script file: stop before this line." },
        allow_submits: { type: "boolean", description: "Let steps marked \"submits\": true run. Without it the run pauses before each." },
        save_as: { type: "string", description: "When every step has worked, save them under this name in the project's .agent-hands/workflows, with inputs by name only." },
        description: { type: "string", description: "With save_as: what the workflow does." },
        secret: { type: "array", items: { type: "string" }, description: "Names of inputs, such as a password, to leave out of every answer." },
        run: { type: "string", description: "A run id from an earlier answer: waits for it and returns what happened since." },
        continue: { type: "boolean", description: "With run: go on after a pause or a failure, from the failed step." },
        from: { type: "integer", description: "With run: go on from this step number." },
        stop: { type: "boolean", description: "With run: stop after the current step." },
        steps: {
          type: "array",
          items: {
            type: "object",
            properties: {
              action: { type: "string", description: "A browser action that works in a tab." },
              as: { type: "string", description: "Keep this step's result under this name." },
              submits: { type: "boolean", description: "Marks a step that sends, buys, posts or deletes something." },
            },
            required: ["action"],
          },
          minItems: 1,
          maxItems: 200,
        },
        continue_on_error: { type: "boolean", description: "Run the remaining steps after a failure. Default false." },
      },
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
        if (args.action === "pause") {
          const { ref_id: refId, ...step } = args;
          const { text, failed } = await handleRun({ ref_id: requireRefId(args, "pause"), steps: [step] }, browserTool.inputSchema, ctx.signal);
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
        attached: userChrome != null,
        claimedTabs: userChrome?.claims ?? 0,
        headlessBrowsers: headless.list(),
      };
    },
  };
}
