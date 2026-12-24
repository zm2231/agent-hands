import { randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, extname, join } from "node:path";
import { Chrome, Output, Tabs, type Landed, type Reached, type TabState } from "@zmerchant/browser-tabs";
import type { BrowserContext, BrowserContextOptions, CDPSession, Locator, Page } from "playwright-core";
import type { Fields, Perform, StepResult } from "../browser/batch.js";
import { KeyedQueue } from "../browser/keyed-queue.js";
import { PageActions } from "../browser/page-actions.js";
import { Runs, type Words } from "../browser/runs.js";
import { describeDownload } from "../browser/snapshot.js";
import { browserFields, checkStep } from "../browser/surface.js";
import { comparedWith, earlierScreenshot } from "../browser/compare-images.js";
import { filmStrip } from "../browser/film.js";
import { checked, layoutScript, type Layout } from "../browser/layout.js";
import { accessibilityScript, speedScript, type Accessibility, type Speed } from "../browser/page-checks.js";
import { offerWindow } from "../browser/tell-user.js";
import { UserWindow } from "../browser/user-window.js";
import { loadWorkflow } from "../browser/workflow-file.js";
import type { Command, Launch } from "./args.js";
import { withoutSecrets } from "./secrets.js";

const IDLE_MS = 30 * 60_000;
const LIMIT = 64 << 20;
const TIMEOUT_MS = 10_000;
const LONG_MS = 30_000;
const STATE_MS = 5_000;
const STUCK_MS = 1_000;
const KEPT = 500;
const UNMATCHED = "nothing on the page matches ";
const VIEWPORT = { width: 1280, height: 720 };
const PLATFORM: Partial<Record<NodeJS.Platform, string>> = { darwin: "Macintosh; Intel Mac OS X 10_15_7", win32: "Windows NT 10.0; Win64; x64" };
const BEFORE_A_PAGE = new Set(["open", "start", "tab new", "state load", "set viewport", "set device", "set network", "set cpu", "set headers", "set offline", "set geo", "set media", "network route", "network unroute", "cookies set", "dialog accept", "dialog dismiss"]);

type Target = { ref: string } | { selector: string };
type Data = Record<string, unknown>;
type StorageState = Awaited<ReturnType<BrowserContext["storageState"]>>;
type Engine = { key: string; dir: string; chrome: Chrome; tabs: Tabs; sessions: Set<Session> };

const RUN_WORDS: Words = {
  ask: () => "See more with: z-agent-browser run",
  goOn: () => "z-agent-browser run --continue",
  allow: "--allow-submits",
  from: (step) => `run --from ${step}`,
  tab: () => undefined,
  openTab: () => "Its tab is still open: z-agent-browser tab",
  caseOf: "Name the case to go on with: --run <its run id>.",
  gone: "Runs are kept until the last session closes.",
};

type Workflow = { url?: string; tab?: string; ownTab?: boolean; signal: AbortSignal; work: (refId: string, perform: Perform, opened?: StepResult) => Promise<void> };

interface Arrival { name: string; closed: boolean }

interface Session {
  name: string;
  owner: string;
  launch: Launch;
  engine: Engine;
  tab?: string;
  context?: BrowserContext;
  state?: StorageState;
  viewport: { width: number; height: number };
  emulated: { device?: string; network?: string; cpu?: number };
  answer?: { accept: boolean; text?: string };
  notes: string[];
  announced: Set<string>;
  messages: Array<{ type: string; text: string; at: string; page: string }>;
  errors: Array<{ message: string; at: string; page: string }>;
  siteHeaders: Map<string, Record<string, string>>;
  siteSessions: Map<Page, CDPSession>;
  pages?: PageActions;
  inWorkflow?: boolean;
  calls: number;
  idle?: ReturnType<typeof setTimeout>;
}

const keep = <T>(list: T[], item: T) => {
  list.push(item);
  if (list.length > KEPT) list.shift();
};
const engineKey = ({ headed, stealth, args, executablePath }: Launch) => JSON.stringify([headed ?? false, stealth ?? false, args ?? [], executablePath ?? ""]);
const closedBefore = (name: string) => new Error(`Session "${name}" was closed before this ran.`);

function isSameFile(one: string, other: string): boolean {
  const [a, b] = [one, other].map((path) => statSync(path, { throwIfNoEntry: false }));
  return a !== undefined && b !== undefined && a.dev === b.dev && a.ino === b.ino;
}

export class Sessions {
  private readonly sessions = new Map<string, Session>();
  private readonly engines = new Map<string, Engine>();
  private readonly queue = new KeyedQueue();
  private readonly ending = new Set<Promise<void>>();
  private readonly unsaved = new Map<string, string>();
  private readonly arrived = new Set<Arrival>();

  private readonly launches = new Map<string, Launch>();
  private readonly lastRun = new Map<string, string>();
  private readonly runNotes = new Map<string, string[]>();
  private runs?: Runs;

  constructor(private readonly options: { emptied?: () => void; idleMs?: number; stateDir?: string } = {}) {}

  get empty(): boolean {
    return this.sessions.size === 0 && this.arrived.size === 0 && this.ending.size === 0;
  }

  async run(name: string, launch: Launch, command: Command, signal?: AbortSignal): Promise<{ data: Data; notes: string[] }> {
    if (command.name === "close") return this.closeNamed(name, command.all === true);
    const arrival: Arrival = { name, closed: false };
    this.arrived.add(arrival);
    try {
      if (command.name === "session list") return { data: { sessions: [...this.sessions.keys()] }, notes: [] };
      if (command.name === "status") {
        const open = this.sessions.get(name);
        return { data: open ? { launched: true, headless: !open.launch.headed, stealth: open.launch.stealth === true } : { launched: false }, notes: [] };
      }
      if (command.name === "run") return await this.runWorkflow(name, launch, command);
      return await this.queue.run(name, () => {
        signal?.throwIfAborted();
        return this.inSession(arrival, launch, command);
      });
    } finally {
      this.arrived.delete(arrival);
      if (this.empty) this.options.emptied?.();
    }
  }

  private async runWorkflow(name: string, launch: Launch, command: Command): Promise<{ data: Data; notes: string[] }> {
    const runs = this.runs ??= this.startRuns();
    const { workflow: file, inputs = {}, cases, until, allowSubmits, from, args, cwd, env } = command as { args?: string[]; cwd?: string; env?: Record<string, string>; workflow?: string; inputs?: Fields; cases?: Fields[]; until?: string; allowSubmits?: boolean; from?: number };
    let answer;
    if (file !== undefined) {
      this.launches.set(name, launch);
      const start = { workflow: loadWorkflow(file), browser: name, until, allowSubmits: allowSubmits === true, args, cwd, env };
      const begun = cases ? runs.beginCases(start, cases, inputs) : runs.begin({ ...start, given: inputs });
      this.lastRun.set(name, begun.id);
      answer = runs.wait(begun);
    } else {
      const id = (command.run as string | undefined) ?? this.lastRun.get(name);
      if (id === undefined) throw new Error(`No workflow has run in session "${name}". Start one with: z-agent-browser run <name>. List them with: z-agent-browser workflows`);
      const run = runs.find(id);
      if (command.stop) run.stop();
      else if (command.continue || from !== undefined) run.continue({ from, until, allowSubmits });
      answer = runs.wait(run, undefined, !command.continue && from === undefined);
    }
    const { id, state, ok, text } = await answer;
    const notes = this.runNotes.get(name) ?? [];
    this.runNotes.delete(name);
    return { data: { run: id, state, ok: ok || state === "running", text }, notes };
  }

  private startRuns(): Runs {
    const { schema, types } = browserFields();
    const at = (refId: string) => {
      const cut = refId.indexOf("/");
      return { name: refId.slice(0, cut), tab: refId.slice(cut + 1) };
    };
    return new Runs({
      tellUser: async (refId, need) => {
        const { name, tab } = at(refId);
        const session = this.sessions.get(name);
        if (!session) throw new Error(`Session "${name}" is closed.`);
        return offerWindow({ offerWindow: () => UserWindow.offer(session.engine.tabs.page({ owner: session.owner, tab }), { executablePath: session.launch.executablePath }) }, refId, need);
      },
      checkerFor: () => (step) => checkStep(step, schema, true),
      hold: async ({ refId, browser, url, ownTab }, work, signal) => {
        const { name, tab } = refId === undefined ? { name: browser!, tab: undefined } : at(refId);
        const arrival: Arrival = { name, closed: false };
        this.arrived.add(arrival);
        try {
          const { notes } = await this.queue.run(name, () => this.inSession(arrival, this.launches.get(name) ?? {}, { name: "workflow", url, tab, ownTab, signal, work }));
          if (notes.length > 0) this.runNotes.set(name, [...this.runNotes.get(name) ?? [], ...notes]);
        } finally {
          this.arrived.delete(arrival);
          if (this.empty) this.options.emptied?.();
        }
      },
      close: async (refId) => {
        const { name, tab } = at(refId);
        const session = this.sessions.get(name);
        await session?.engine.tabs.close({ owner: session.owner, tab });
      },
    }, types, { answerMs: Infinity, budget: Infinity, words: RUN_WORDS });
  }

  private async inWorkflow(session: Session, current: string, { url, tab: known, ownTab, signal, work }: Workflow): Promise<Data> {
    const { tabs } = session.engine;
    const { owner } = session;
    if (known !== undefined && !(await tabs.list({ owner })).tabs.some(({ tab }) => tab === known)) throw new Error("The tab of this run is closed. Start the workflow again.");
    const tab = known ?? (ownTab ? (await this.openTab(session)).tab : current);
    if (!ownTab) session.tab = tab;
    const pages = session.pages ??= new PageActions(tabs, owner, (id) => `${session.name}/${id}`);
    session.inWorkflow = true;
    try {
      const opened = url === undefined ? undefined : await pages.landed(await tabs.navigate({ owner, tab, url }), `Opened ${url.slice(0, 300)}`);
      await work(`${session.name}/${tab}`, (action, fields) => pages.perform(tab, action, fields, signal), opened);
    } finally {
      session.inWorkflow = false;
    }
    return { done: true };
  }

  async closeAll(): Promise<void> {
    for (const arrival of this.arrived) arrival.closed = true;
    for (const session of [...this.sessions.values()]) this.endQuietly(session);
    await Promise.all(this.ending);
  }

  private async closeNamed(name: string, all: boolean): Promise<{ data: Data; notes: string[] }> {
    const running = this.sessions.size > 0 || this.arrived.size > 0;
    const waiting = [...this.arrived].filter((arrival) => all || arrival.name === name);
    const session = this.sessions.get(name);
    const closed = all ? running : session !== undefined || waiting.length > 0;
    for (const arrival of waiting) arrival.closed = true;
    if (all) await this.closeAll();
    else if (session) await this.end(session);
    if (this.empty) this.options.emptied?.();
    return { data: { closed, running }, notes: this.takeUnsaved(all ? undefined : name) };
  }

  private takeUnsaved(name?: string): string[] {
    const names = name === undefined ? [...this.unsaved.keys()] : [name];
    return names.flatMap((key) => {
      const note = this.unsaved.get(key);
      this.unsaved.delete(key);
      return note ? [note] : [];
    });
  }

  private async inSession(arrival: Arrival, launch: Launch, command: Command): Promise<{ data: Data; notes: string[] }> {
    const { name } = arrival;
    const unlessClosed = () => { if (arrival.closed) throw closedBefore(name); };
    unlessClosed();
    let session = this.sessions.get(name);
    const notes: string[] = [];
    if (!session && !BEFORE_A_PAGE.has(command.name) && !(command.name === "workflow" && command.tab === undefined)) {
      throw new Error(`No page is open in session "${name}". Start with: z-agent-browser open <url>. Sessions close after 30 minutes without use.`);
    }
    if (command.name === "start" || command.name === "state load") {
      if (session && (command.name === "state load" || !sameLaunch(session.launch, launch))) {
        const url = session.tab ? session.context?.pages().at(-1)?.url() : undefined;
        if (command.name === "state load") launch = { ...session.launch, ...launch };
        await this.end(session);
        session = undefined;
        if (command.name === "state load" && url?.startsWith("http")) command = { ...command, url };
      }
    } else if (session) {
      const ignored = Object.entries(launch).filter(([key, value]) => key !== "persist" && key !== "state" && JSON.stringify(session!.launch[key as keyof Launch]) !== JSON.stringify(value)).map(([key]) => key);
      if (ignored.length > 0) notes.push(`${ignored.join(", ")} had no effect: session "${name}" is already open. Use start with those options to start it over.`);
      if (launch.persist) session.launch.persist = true;
    }
    if (!session) await Promise.allSettled(this.ending);
    unlessClosed();
    session ??= this.begin(name, launch, command.name === "state load" ? String(command.path) : undefined);
    const current = session;
    clearTimeout(current.idle);
    current.calls++;
    try {
      const data = await this.perform(current, command);
      return { data, notes: [...notes, ...current.notes.splice(0)] };
    } catch (error) {
      if (!current.tab) await this.end(current);
      throw this.explained(current, command, error);
    } finally {
      current.calls--;
      this.rest(current);
    }
  }

  private explained(session: Session, { target }: Command, error: unknown): unknown {
    if (!(error instanceof Error) || !target || !session.tab) return error;
    const { selector } = target as { selector?: string };
    if (selector !== undefined && error.message.startsWith(UNMATCHED)) return new Error(`Nothing on the page matches ${JSON.stringify(selector)}.`, { cause: error });
    const [, ms, reason] = /Timeout (\d+)ms exceeded\.?\s*(.*)$/s.exec(error.message) ?? [];
    if (!ms) return error;
    const why = `was not ready within ${ms} ms: ${reason || "it may be hidden, disabled or covered"}.`;
    return new Error(selector === undefined ? `The element ${why} Take a new snapshot.` : `${JSON.stringify(selector)} is on the page but ${why}`, { cause: error });
  }

  private rest(session: Session): void {
    if (this.sessions.get(session.name) !== session || session.calls > 0) return;
    session.idle = setTimeout(() => this.endQuietly(session), this.options.idleMs ?? IDLE_MS);
  }

  private begin(name: string, launch: Launch, statePath?: string): Session {
    const session: Session = {
      name, owner: `${name} ${randomUUID()}`, launch: { ...launch }, engine: this.engineFor(launch), viewport: { ...VIEWPORT }, emulated: {},
      state: this.savedState(name, launch, statePath), notes: [], announced: new Set(), messages: [], errors: [], siteHeaders: new Map(), siteSessions: new Map(), calls: 0,
    };
    this.sessions.set(name, session);
    session.engine.sessions.add(session);
    if (launch.persist && !statePath && session.state && (session.state.cookies.length > 0 || session.state.origins.some(({ localStorage }) => localStorage.length > 0))) session.notes.push(`Session "${name}" starts with the logins it saved last time, because of --persist or AGENT_BROWSER_PERSIST. Use another --session name to start without them.`);
    session.notes.push(...this.takeUnsaved(name));
    return session;
  }

  private statePath(name: string, launch: Launch): string {
    return launch.state ?? join(this.options.stateDir ?? join(homedir(), ".z-agent-browser", "sessions"), `${name}.json`);
  }

  private savedState(name: string, launch: Launch, given?: string): StorageState | undefined {
    const path = given ?? (launch.state || launch.persist ? this.statePath(name, launch) : undefined);
    if (!path || (!given && launch.persist && !existsSync(path))) return undefined;
    try {
      return JSON.parse(readFileSync(path, "utf8")) as StorageState;
    } catch (error) {
      throw new Error(`Could not read the saved state in ${path}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private engineFor(launch: Launch): Engine {
    const key = engineKey(launch);
    const known = this.engines.get(key);
    if (known) return known;
    const dir = join(tmpdir(), `z-agent-browser-${randomUUID()}`);
    const sessions = new Set<Session>();
    const byOwner = (owner: string) => [...sessions].find((session) => session.owner === owner)!;
    const chrome = new Chrome({
      dir,
      scripts: true,
      headless: !launch.headed,
      executablePath: launch.executablePath,
      args: [...(launch.stealth ? ["--disable-blink-features=AutomationControlled"] : []), ...(launch.args ?? [])],
      disconnected: () => {
        tabs.forget();
        for (const session of [...sessions]) this.endQuietly(session);
      },
    });
    const tabs = new Tabs({
      browser: chrome,
      output: new Output(join(dir, "out")),
      context: (owner) => contextOptions(byOwner(owner), chrome.browser?.version() ?? ""),
      prepare: (owner, context) => this.watch(byOwner(owner), context),
      answer: (owner, dialog) => {
        const session = byOwner(owner);
        if (session.inWorkflow) return undefined;
        const reply = session.answer ?? { accept: dialog.type === "beforeunload" };
        if (dialog.type !== "beforeunload") session.notes.push(`The page showed ${dialog.type} ${JSON.stringify(dialog.message.slice(0, 300))}, which was ${reply.accept ? "accepted" : "dismissed"}.${session.answer ? "" : " To accept dialogs, run dialog accept first."}`);
        return reply;
      },
    });
    const engine: Engine = { key, dir, chrome, tabs, sessions };
    this.engines.set(key, engine);
    return engine;
  }

  private watch(session: Session, context: BrowserContext): void {
    session.context = context;
    context.on("console", (message) => {
      const { url, lineNumber } = message.location();
      keep(session.messages, { type: message.type(), text: message.text(), at: url ? `${url}:${lineNumber + 1}` : "", page: message.page()?.url() ?? "" });
    });
    context.on("weberror", (error) => {
      const thrown = error.error();
      const at = /(?:\(|at )((?:https?|file|blob|data):.*?:\d+):\d+\)?$/m.exec(thrown?.stack ?? "")?.[1] ?? "";
      keep(session.errors, { message: thrown?.message ?? String(thrown), at, page: error.page()?.url() ?? "" });
    });
    context.on("page", (page) => {
      page.on("close", () => {
        session.siteSessions.delete(page);
        if (session.launch.headed && context.pages().length === 0) this.endQuietly(session);
      });
      if (session.siteHeaders.size > 0) void this.sendSiteHeaders(session, page).catch(() => {});
    });
  }

  private endQuietly(session: Session): void {
    this.end(session).catch((error) => console.error(`Closing session "${session.name}": ${withoutSecrets(error)}`));
  }

  private end(session: Session): Promise<void> {
    if (this.sessions.get(session.name) !== session) return Promise.resolve();
    this.sessions.delete(session.name);
    clearTimeout(session.idle);
    const work: Promise<void> = this.finish(session).finally(() => {
      this.ending.delete(work);
      if (this.empty) this.options.emptied?.();
    });
    this.ending.add(work);
    return work;
  }

  private async finish(session: Session): Promise<void> {
    const { engine, launch, context, name } = session;
    try {
      if (launch.persist && context) writePrivate(this.statePath(name, launch), await this.lastState(session, context));
    } catch (error) {
      this.unsaved.set(name, `The logins of session "${name}" were not saved when it closed: ${withoutSecrets(error)}`);
    } finally {
      await engine.tabs.closeOwner({ owner: session.owner }).catch(() => {});
      engine.sessions.delete(session);
      if (engine.sessions.size === 0) {
        this.engines.delete(engine.key);
        await engine.chrome.close();
        rmSync(engine.dir, { recursive: true, force: true });
      }
    }
  }

  // storageState runs a script in every page and has no time limit of its own.
  private async lastState({ name, state }: Session, context: BrowserContext): Promise<StorageState> {
    try {
      return await inTime(context.storageState());
    } catch (error) {
      if (!(error instanceof Late)) throw error;
    }
    await Promise.all(context.pages().map((page) => inTime(page.evaluate("1"), STUCK_MS).catch((error) => error instanceof Late ? inTime(page.close()).catch(() => {}) : undefined)));
    return inTime(context.storageState()).catch(async () => {
      const cookies = await inTime(context.cookies());
      this.unsaved.set(name, `A page in session "${name}" did not answer when it closed, so its cookies were saved but new localStorage was not. A site that keeps its login there may ask for it again.`);
      return { cookies, origins: state?.origins ?? [] };
    });
  }

  private async sendSiteHeaders(session: Session, page: Page): Promise<void> {
    let cdp = session.siteSessions.get(page);
    if (!cdp) {
      cdp = await page.context().newCDPSession(page);
      session.siteSessions.set(page, cdp);
      const own = cdp;
      own.on("Fetch.requestPaused", ({ requestId, request }) => {
        const extra = session.siteHeaders.get(originOf(request.url)) ?? {};
        const replaced = new Set(Object.keys(extra).map((name) => name.toLowerCase()));
        const headers = Object.entries({ ...Object.fromEntries(Object.entries(request.headers).filter(([name]) => !replaced.has(name.toLowerCase()))), ...extra });
        own.send("Fetch.continueRequest", { requestId, headers: headers.map(([name, value]) => ({ name, value })) }).catch(() => {});
      });
    }
    await cdp.send("Fetch.enable", { patterns: [...session.siteHeaders.keys()].map((origin) => ({ urlPattern: `${origin}/*` })) });
  }

  private async openTab(session: Session, url?: unknown): Promise<Reached> {
    if (this.sessions.get(session.name) !== session) throw closedBefore(session.name);
    return session.engine.tabs.open({ owner: session.owner, ...(url ? { url: String(url) } : {}) });
  }

  private async blank(session: Session): Promise<string> {
    const opened = await this.openTab(session);
    session.tab = opened.tab;
    if (session.launch.headed) await session.engine.chrome.browser?.contexts()[0]?.pages()[0]?.close();
    await this.resize(session);
    return opened.tab;
  }

  private async resize(session: Session): Promise<void> {
    const { width, height } = session.viewport;
    const at = { owner: session.owner, tab: session.tab! };
    if (Object.keys(session.emulated).length > 0) {
      await session.engine.tabs.emulate({ ...at, ...session.emulated });
      return void await session.engine.tabs.resize({ ...at, width, height });
    }
    if (width === VIEWPORT.width && height === VIEWPORT.height && !session.context?.pages().some((page) => page.viewportSize()?.width !== width || page.viewportSize()?.height !== height)) return;
    await session.engine.tabs.resize({ ...at, width, height });
  }

  private async current(session: Session): Promise<string> {
    const { tabs } = await session.engine.tabs.list({ owner: session.owner });
    if (session.tab && tabs.some(({ tab }) => tab === session.tab)) return session.tab;
    const last = tabs.at(-1);
    if (!last) return this.blank(session);
    if (session.tab) session.notes.push(`The tab closed itself, so tab ${tabs.length - 1} is the current one: ${last.url}`);
    session.tab = last.tab;
    await this.resize(session);
    return last.tab;
  }

  private async perform(session: Session, command: Command): Promise<Data> {
    const { tabs } = session.engine;
    const tab = await this.current(session);
    const at = { owner: session.owner, tab };
    const target = command.target as Target | undefined;
    const refs = target && "ref" in target ? [target.ref] : [];
    const noted = async <T extends Partial<Landed>>(work: Promise<T>): Promise<T> => {
      const state = await work;
      for (const file of state.downloads ?? []) session.notes.push(`Download: ${describeDownload(file)}`);
      if (state.opened) {
        const all = (await tabs.list({ owner: session.owner })).tabs;
        for (const opened of state.opened.filter(({ tab: id }) => !session.announced.has(id))) session.notes.push(`A new tab opened: ${opened.url}. Switch to it with: tab ${all.findIndex((entry) => entry.tab === opened.tab)}`);
        for (const opened of state.opened) session.announced.add(opened.tab);
      }
      return state;
    };
    const use = async <T>(work: (page: Page, element: () => Locator) => Promise<T>, more: { settle?: boolean; leaves?: boolean; timeoutMs?: number } = {}): Promise<T> => {
      const outcome = await noted(tabs.use({ ...at, refs, ...more }, (page, byRef) => work(page, () => {
        if (!target) throw new Error("An element is required.");
        return "ref" in target ? byRef(target.ref) : page.locator(target.selector);
      })));
      return outcome.value as T;
    };
    const change = async (work: (page: Page, element: () => Locator) => Promise<unknown>, data: Data = { done: true }) => {
      await use(work, { settle: true });
      return data;
    };
    const where = async (state?: TabState): Promise<Data> => {
      const { url, title } = state ?? (await tabs.list({ owner: session.owner })).tabs.find((entry) => entry.tab === session.tab)!;
      return { url, title };
    };
    const reached = async ({ status, ...state }: Reached): Promise<Data> => {
      const failed = status !== undefined && status >= 400;
      if (failed) session.notes.push(`The server answered this page with HTTP ${status}.`);
      return { ...await where(state), ...(failed ? { status } : {}) };
    };
    const moved = async (work: (page: Page) => Promise<unknown>) => {
      await use(work, { settle: true, leaves: true, timeoutMs: LONG_MS + TIMEOUT_MS });
      return where();
    };

    switch (command.name) {
      case "start": return { configured: true, headless: !session.launch.headed, stealth: session.launch.stealth === true };
      case "state load": return typeof command.url === "string" ? reached(await tabs.navigate({ ...at, url: command.url })) : { done: true };
      case "open": {
        const url = String(command.url);
        if (command.headers) {
          session.siteHeaders.set(originOf(url), command.headers as Record<string, string>);
          await Promise.all(session.context!.pages().map((page) => this.sendSiteHeaders(session, page)));
        }
        if (!command.waitUntil || command.waitUntil === "load") return reached(await tabs.navigate({ ...at, url }));
        const response = await use((page) => page.goto(url, { waitUntil: command.waitUntil as "commit", timeout: LONG_MS }), { leaves: true, timeoutMs: LONG_MS + TIMEOUT_MS });
        return reached({ ...await where(), status: response?.status() } as Reached);
      }
      case "back": return moved((page) => page.goBack({ timeout: LONG_MS }));
      case "forward": return moved((page) => page.goForward({ timeout: LONG_MS }));
      case "reload": return moved((page) => page.reload({ timeout: LONG_MS }));

      case "click": await noted(tabs.act({ ...at, ...target, kind: "click" })); return { clicked: true };
      case "fill": await noted(tabs.act({ ...at, ...target, kind: "type", text: String(command.text) })); return { filled: true };
      case "hover": await noted(tabs.act({ ...at, ...target, kind: "hover" })); return { hovered: true };
      case "select": await noted(tabs.act({ ...at, ...target, kind: "select", values: command.values as string[] })); return { selected: command.values };
      case "upload": await noted(tabs.act({ ...at, ...target, kind: "upload", files: command.files as string[] })); return { uploaded: command.files };
      case "press": await noted(tabs.act({ ...at, kind: "press", key: String(command.key) })); return { pressed: true };
      case "type": return change((_, element) => element().pressSequentially(String(command.text), { timeout: TIMEOUT_MS }), { typed: true });
      case "dblclick": return change((_, element) => element().dblclick({ timeout: TIMEOUT_MS }));
      case "focus": return change((_, element) => element().focus({ timeout: TIMEOUT_MS }), { focused: true });
      case "check": return change((_, element) => element().check({ timeout: TIMEOUT_MS }));
      case "uncheck": return change((_, element) => element().uncheck({ timeout: TIMEOUT_MS }));
      case "keydown": return change((page) => page.keyboard.down(String(command.key)));
      case "keyup": return change((page) => page.keyboard.up(String(command.key)));
      case "drag": {
        const to = command.to as Target;
        await noted(tabs.use({ ...at, refs: [...refs, ...("ref" in to ? [to.ref] : [])], settle: true }, (page, byRef) => {
          const find = (end: Target) => "ref" in end ? byRef(end.ref) : page.locator(end.selector);
          return find(target!).dragTo(find(to), { timeout: TIMEOUT_MS });
        }));
        return { dragged: true };
      }
      case "scroll": {
        const direction = command.direction as string;
        const amount = Number(command.amount);
        if (direction === "top" || direction === "bottom") await tabs.scroll({ ...at, to: direction });
        else if (direction === "left" || direction === "right") await use((page) => page.mouse.wheel(direction === "left" ? -amount : amount, 0));
        else if (amount !== 0) await tabs.scroll({ ...at, by: direction === "up" ? -amount : amount });
        return { scrolled: true };
      }
      case "scrollintoview": return change((_, element) => element().scrollIntoViewIfNeeded({ timeout: TIMEOUT_MS }), { scrolled: true });
      case "find": return this.find(command, use, change);
      case "mouse move": return change((page) => page.mouse.move(Number(command.x), Number(command.y)));
      case "mouse down": return change((page) => page.mouse.down({ button: command.button as "left" }));
      case "mouse up": return change((page) => page.mouse.up({ button: command.button as "left" }));
      case "mouse wheel": return change((page) => page.mouse.wheel(Number(command.dx), Number(command.dy)));
      case "workflow": return this.inWorkflow(session, tab, command as unknown as Workflow);
      case "dialog accept": case "dialog dismiss": {
        const answer = { accept: command.name === "dialog accept", text: command.text as string | undefined };
        await tabs.dialog({ ...at, ...answer }).catch((error) => {
          if (error.code !== "no_dialog") throw error;
          session.answer = answer;
        });
        return { done: true };
      }

      case "snapshot": {
        const { snapshot = "" } = await tabs.snapshot({ ...at, ...target, limit: LIMIT, interactive: command.interactive === true, depth: command.depth as number | undefined });
        return { snapshot: refFirst(command.compact ? withoutBareContainers(snapshot) : snapshot) };
      }
      case "eval": {
        const { result } = await tabs.evaluate({ ...at, limit: LIMIT, expression: String(command.script), json: true, timeoutMs: LONG_MS });
        return result === undefined || result === "undefined" ? { done: true } : { result: JSON.parse(result) };
      }
      case "layout": {
        const { result } = await tabs.evaluate({ ...at, ...target, limit: LIMIT, expression: layoutScript, json: true });
        if (result === undefined) throw new Error("A dialog is open, so the layout cannot be read. Answer it with: dialog accept, or dialog dismiss");
        return { ...checked("layout", JSON.parse(result) as Layout, command.strict === true) };
      }
      case "accessibility": case "speed": {
        const { result } = await tabs.evaluate({ ...at, ...target, limit: LIMIT, expression: command.name === "speed" ? speedScript : accessibilityScript(), json: true });
        if (result === undefined) throw new Error("A dialog is open, so the page cannot be checked. Answer it with: dialog accept, or dialog dismiss");
        return { ...checked(String(command.name), JSON.parse(result) as Accessibility | Speed, command.strict === true) };
      }
      case "film": {
        const path = typeof command.path === "string" ? command.path : join(tmpdir(), `z-agent-browser-${session.name}-${Date.now()}.png`);
        const { frames, ...state } = await noted(tabs.film({ ...at, ...target, ms: command.ms as number | undefined, frames: command.frames as number | undefined }));
        if (state.closed) session.notes.push("The page closed its own tab.");
        if (frames.length === 0) throw new Error("The page closed or opened a dialog before the first picture.");
        const { image, ...strip } = filmStrip(frames);
        writeFileSync(path, image);
        return { ...state, path, ...strip };
      }
      case "screenshot": {
        const path = typeof command.path === "string" ? command.path : join(tmpdir(), `z-agent-browser-${session.name}-${Date.now()}.png`);
        const before = command.compare === undefined ? undefined : await earlierScreenshot(String(command.compare));
        const markedPath = path.replace(/(\.png)?$/i, "-changes.png");
        for (const written of before ? [path, markedPath] : []) if (isSameFile(written, String(command.compare))) throw new Error(`This would write over the picture to compare with, at ${written}. Save the new screenshot under another name.`);
        const type = /^\.jpe?g$/i.test(extname(path)) ? "jpeg" as const : "png" as const;
        if (session.emulated.device) {
          const { file } = await tabs.screenshot({ ...at, ...target, fullPage: command.full === true, type });
          if (!file) throw new Error("A dialog is open, so no screenshot was taken. Answer it with: dialog accept, or dialog dismiss");
          copyFileSync(file, path);
        } else await use((page, element) => target ? element().screenshot({ path, type, timeout: LONG_MS }) : page.screenshot({ path, type, fullPage: command.full === true, timeout: LONG_MS }), { timeoutMs: LONG_MS + TIMEOUT_MS });
        if (before === undefined) return { path };
        return { path, ...await comparedWith(before, readFileSync(path), command.maxChanged as number | undefined, async (marked) => {
          writeFileSync(markedPath, marked);
          return markedPath;
        }) };
      }
      case "pdf": {
        if (session.launch.headed) throw new Error("A PDF needs a headless session: leave out --headed.");
        await use((page) => page.pdf({ path: String(command.path) }), { timeoutMs: LONG_MS });
        return { path: command.path };
      }
      case "get text": return { text: await use((_, element) => element().evaluate(textIn, undefined, { timeout: TIMEOUT_MS })) };
      case "get html": return { html: await use((_, element) => element().innerHTML({ timeout: TIMEOUT_MS })) };
      case "get value": return { value: await use((_, element) => element().inputValue({ timeout: TIMEOUT_MS })) };
      case "get attr": return { value: await use((_, element) => element().getAttribute(String(command.attribute), { timeout: TIMEOUT_MS })) };
      case "get box": return { box: await use((_, element) => element().boundingBox({ timeout: TIMEOUT_MS })) };
      case "get count": return { count: await use((page) => page.locator(String(command.selector)).count()) };
      case "get url": return { url: (await where()).url };
      case "get title": return { title: (await where()).title || await use((page) => page.title(), { timeoutMs: STUCK_MS }) };
      case "is visible": return { visible: await use((_, element) => element().isVisible()) };
      case "is enabled": return { enabled: await use((_, element) => element().isEnabled({ timeout: TIMEOUT_MS })) };
      case "is checked": return { checked: await use((_, element) => element().isChecked({ timeout: TIMEOUT_MS })) };
      case "console": return { messages: command.clear ? session.messages.splice(0) : session.messages };
      case "errors": return { errors: command.clear ? session.errors.splice(0) : session.errors };

      case "wait": return this.wait(session, at, command, target, use);

      case "cookies get": return { cookies: await session.context!.cookies() };
      case "cookies set": {
        const cookie = command.cookie as Parameters<BrowserContext["addCookies"]>[0][number];
        const site = cookie.url || cookie.domain ? {} : { url: String((await where()).url) };
        if (site.url && !/^https?:/.test(site.url)) throw new Error("Open the cookie's site first, or name it with --url or --domain.");
        await session.context!.addCookies([{ ...cookie, ...site }]);
        return { set: true };
      }
      case "cookies clear": await session.context!.clearCookies(); return { cleared: true };
      case "storage": {
        const { area, op, key, value } = command as unknown as { area: string; op: string; key?: string; value?: string };
        const result = await use((page) => page.evaluate(({ area, op, key, value }) => {
          const store = area === "local" ? localStorage : sessionStorage;
          if (op === "set") store.setItem(key!, value!);
          else if (op === "clear") store.clear();
          else return key === undefined ? { ...store } : store.getItem(key);
        }, { area, op, key, value }));
        return op === "get" ? { result: result ?? null } : { done: true };
      }
      case "network route": {
        const body = command.body as string | undefined;
        await session.context!.route(String(command.url), (route) => {
          if (command.abort) return route.abort();
          if (body === undefined && command.status === undefined) return route.fallback();
          return route.fulfill({ status: Number(command.status ?? 200), body: body ?? "", contentType: String(command.contentType ?? (isJson(body) ? "application/json" : "text/plain")) });
        });
        return { routed: command.url };
      }
      case "network unroute":
        if (command.url === undefined) await session.context!.unrouteAll({ behavior: "ignoreErrors" });
        else await session.context!.unroute(String(command.url));
        return { unrouted: command.url ?? "all" };
      case "downloads": return { downloads: (await tabs.downloads({ ...at, id: command.id as string | undefined })).downloads };
      case "network requests": {
        const { requests, dropped } = await tabs.requests({ ...at, limit: LIMIT, filter: command.filter as string | undefined, failed: command.failed === true, clear: command.clear === true });
        return { requests: requests ? requests.split("\n") : [], ...(dropped ? { dropped } : {}) };
      }
      case "network get": {
        const { request, requestFile, body, file, bytes, missing } = await tabs.request({ ...at, limit: LIMIT, id: String(command.id), secrets: command.secrets === true });
        return { request, ...(requestFile ? { requestPath: requestFile } : {}), ...(missing ? { missing } : body === undefined ? { path: file, bytes } : { body }) };
      }
      case "set viewport": {
        const viewport = { width: Number(command.width), height: Number(command.height) };
        await tabs.resize({ ...at, ...viewport });
        session.viewport = viewport;
        return viewport;
      }
      case "set device": case "set network": case "set cpu": {
        const { device, network, cpu } = command as { device?: string; network?: string; cpu?: number };
        const { viewport, ...now } = await tabs.emulate({ ...at, device, network, cpu });
        session.emulated = { ...session.emulated, ...(device === undefined ? {} : { device }), ...(network === undefined ? {} : { network }), ...(cpu === undefined ? {} : { cpu }) };
        if (device !== undefined) session.viewport = viewport ?? { ...VIEWPORT };
        if (device !== undefined && !viewport) await tabs.resize({ ...at, ...VIEWPORT });
        return { device: now.device, network: now.network, cpu: now.cpu, ...(now.device ? { viewport: session.viewport } : {}) };
      }
      case "set headers": await session.context!.setExtraHTTPHeaders(command.headers as Record<string, string>); return { set: true };
      case "set offline": await session.context!.setOffline(command.offline === true); return { offline: command.offline };
      case "set geo":
        await session.context!.grantPermissions(["geolocation"]);
        await session.context!.setGeolocation({ latitude: Number(command.latitude), longitude: Number(command.longitude) });
        return { set: true };
      case "set media": return change((page) => page.emulateMedia({ ...(command.dark ? { colorScheme: "dark" } : command.light ? { colorScheme: "light" } : {}), ...(command.reducedMotion ? { reducedMotion: "reduce" } : {}) }), { set: true });
      case "state save":
        writePrivate(String(command.path), await inTime(session.context!.storageState()).catch((error: unknown) => {
          throw error instanceof Late ? new Error("A page is not answering, so its storage could not be read. Open another page in that tab, or close the tab, and try again.", { cause: error }) : error;
        }));
        return { path: command.path };

      case "tab list": return { tabs: (await tabs.list({ owner: session.owner })).tabs.map(({ tab: id, title, url }, index) => ({ index, title, url, active: id === session.tab })) };
      case "tab new": {
        if (Object.keys(session.emulated).length === 0 || !command.url) {
          const opened = await this.openTab(session, command.url);
          session.tab = opened.tab;
          await this.resize(session);
          return reached(opened);
        }
        session.tab = (await this.openTab(session)).tab;
        await this.resize(session);
        return reached(await tabs.navigate({ owner: session.owner, tab: session.tab, url: String(command.url) }));
      }
      case "tab switch": case "tab close": {
        const all = (await tabs.list({ owner: session.owner })).tabs;
        const chosen = command.index === undefined ? all.find((entry) => entry.tab === tab) : all[Number(command.index)];
        if (!chosen) throw new Error(`There is no tab ${command.index}. Run tab to list them.`);
        if (command.name === "tab close") {
          if (all.length === 1) throw new Error("This is the only tab. To end the session, run close.");
          await tabs.close({ owner: session.owner, tab: chosen.tab });
          if (chosen.tab === tab) session.tab = undefined;
          return where(await this.stateOf(session, await this.current(session)));
        }
        session.tab = chosen.tab;
        await this.resize(session);
        return where(chosen);
      }
      default: throw new Error(`Unhandled command: ${command.name}`);
    }
  }

  private async stateOf(session: Session, tab: string): Promise<TabState> {
    return (await session.engine.tabs.list({ owner: session.owner })).tabs.find((entry) => entry.tab === tab)!;
  }

  private async wait(session: Session, at: { owner: string; tab: string }, command: Command, target: Target | undefined, use: <T>(work: (page: Page) => Promise<T>, more?: { timeoutMs?: number }) => Promise<T>): Promise<Data> {
    const timeoutMs = Math.min(Number(command.timeoutMs ?? LONG_MS), LONG_MS);
    const url = command.url as string | undefined;
    const late = async (error: unknown): Promise<never> => {
      if (!/^waited |Timeout \d+ms exceeded/.test((error as Error).message)) throw error;
      const now = (await session.engine.tabs.list({ owner: session.owner })).tabs.find(({ tab }) => tab === at.tab)?.url;
      throw new Error(`waited ${timeoutMs} ms for the address ${url}, which did not come. The page is at ${now}`, { cause: error });
    };
    if (url?.includes("*")) await use((page) => page.waitForURL(url, { timeout: timeoutMs }), { timeoutMs: timeoutMs + TIMEOUT_MS }).catch(late);
    else if (url) await session.engine.tabs.wait({ ...at, timeoutMs, url }).catch(late);
    else if (command.load && command.load !== "networkidle") await use((page) => page.waitForLoadState(command.load as "load", { timeout: timeoutMs }), { timeoutMs: timeoutMs + TIMEOUT_MS });
    else await session.engine.tabs.wait({ ...at, ...target, timeoutMs, text: command.text as string | undefined, expression: command.fn as string | undefined, idle: command.load === "networkidle" });
    return { waited: true };
  }

  private async find(command: Command, use: <T>(work: (page: Page) => Promise<T>) => Promise<T>, change: (work: (page: Page) => Promise<unknown>, data?: Data) => Promise<Data>): Promise<Data> {
    const { by, value, index, action, text, accessibleName: name, exact } = command as unknown as { by: string; value: string; index: number; action: string; text: string; accessibleName?: string; exact: boolean };
    const locate = (page: Page): Locator => {
      switch (by) {
        case "role": return page.getByRole(value as "button", { name, exact });
        case "text": return page.getByText(value, { exact });
        case "label": return page.getByLabel(value, { exact });
        case "placeholder": return page.getByPlaceholder(value, { exact });
        case "alt": return page.getByAltText(value, { exact });
        case "title": return page.getByTitle(value, { exact });
        case "testid": return page.getByTestId(value);
        default: return page.locator(value).nth(index);
      }
    };
    const timeout = TIMEOUT_MS;
    if (action === "text") return { text: await use((page) => locate(page).evaluate(textIn, undefined, { timeout })) };
    return change((page) => {
      const element = locate(page);
      switch (action) {
        case "fill": return element.fill(text, { timeout });
        case "type": return element.pressSequentially(text, { timeout });
        case "dblclick": return element.dblclick({ timeout });
        case "check": return element.check({ timeout });
        case "uncheck": return element.uncheck({ timeout });
        case "hover": return element.hover({ timeout });
        case "focus": return element.focus({ timeout });
        default: return element.click({ timeout, noWaitAfter: true });
      }
    });
  }
}

class Late extends Error {}

async function inTime<T>(work: Promise<T>, ms = STATE_MS): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Late(`no answer within ${ms} ms`)), ms); });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

function sameLaunch(open: Launch, wanted: Launch): boolean {
  const kinds = ["headed", "stealth", "ignoreHttpsErrors", "state", "userAgent", "proxy", "executablePath", "args"] as const;
  return kinds.every((kind) => JSON.stringify(open[kind]) === JSON.stringify(wanted[kind]));
}

function contextOptions({ launch, state }: Session, version: string): BrowserContextOptions {
  const plain = launch.stealth && !launch.headed
    ? `Mozilla/5.0 (${PLATFORM[process.platform] ?? "X11; Linux x86_64"}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${version.split(".")[0]}.0.0.0 Safari/537.36`
    : undefined;
  const userAgent = launch.userAgent ?? plain;
  return {
    ...(userAgent ? { userAgent } : {}),
    ...(launch.proxy ? { proxy: { server: launch.proxy } } : {}),
    ...(launch.ignoreHttpsErrors ? { ignoreHTTPSErrors: true } : {}),
    ...(state ? { storageState: state } : {}),
  };
}

function textIn(node: Element): string {
  if (!node.querySelector("script, style, noscript, template")) return node.textContent ?? "";
  const copy = node.cloneNode(true) as Element;
  for (const hidden of copy.querySelectorAll("script, style, noscript, template")) hidden.remove();
  return copy.textContent ?? "";
}

const BARE = /^\s*- (?:generic|list|listitem|group|paragraph|region|main|banner|navigation|contentinfo|complementary|article|table|rowgroup|row|document)(?: \[[^\]]*\])*:?$/;

function withoutBareContainers(tree: string): string {
  return tree.split("\n").filter((line) => !BARE.test(line)).join("\n");
}

const STATES = /((?: \[(?:active|checked(?:=mixed)?|disabled|expanded|level=\d+|pressed(?:=mixed)?|selected)\])*)( \[ref=(?:f\d+)?e\d+\])(?: \[cursor=pointer\])?(?=:|$)/gm;

function refFirst(tree: string): string {
  return tree.replace(STATES, "$2$1");
}

function originOf(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return url;
  }
}

function isJson(text = ""): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

function writePrivate(path: string, data: unknown): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const part = `${path}.${randomUUID()}.part`;
  try {
    writeFileSync(part, JSON.stringify(data, null, 2), { mode: 0o600, flag: "wx" });
    renameSync(part, path);
  } finally {
    rmSync(part, { force: true });
  }
}
