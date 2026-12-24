// Named headless browsers: one Chrome per agent-hands process, private cookies and tabs per name.

import { cut } from "../kernel/cut.js";
import { randomUUID } from "node:crypto";
import { readFileSync, rmSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Chrome, Output, Tabs, type Action, type Landed, type Reached, type TabState } from "@zmerchant/browser-tabs";
import { parseKey } from "./actions/press-key.js";
import { NETWORK_EXPRESSION, formatNetwork } from "./actions/network.js";
import { saveScreenshot, storedResult } from "./artifacts.js";
import { KeyedQueue } from "./keyed-queue.js";
import { PageHistory, type PageRead } from "./page-history.js";
import { renderSnapshot, showPage } from "./snapshot.js";
import type { Perform } from "./batch.js";

const IDLE_MS = 30 * 60_000;
const WHOLE_RESULT_BYTES = 64 << 20;
const LINE_CHARS = 2_000;
const ECHO_CHARS = 300;
const NAME = /^[a-z][a-z0-9_-]{0,31}$/i;
const RESERVED = new Set(["user", "chrome", "default"]);

type Fields = Record<string, unknown>;
type Result = Record<string, unknown> | string;
type Arrival = { status?: number; settled?: false; opened?: Array<{ ref_id: string; url: string }>; opened_more?: number };
type Engine = { chrome: Chrome; tabs: Tabs; dir: string };
type Entry = { calls: number; opened: boolean; timer?: ReturnType<typeof setTimeout> };

export const HEADLESS_HINT =
  'For a page that needs no login, you can open a private headless browser instead: {"action":"open","browser":"qa","url":"..."}.';

export function parseHeadlessRef(refId: unknown): { name: string; tab: string } | null {
  if (typeof refId !== "string") return null;
  const cut = refId.indexOf("/");
  return cut > 0 ? { name: refId.slice(0, cut), tab: refId.slice(cut + 1) } : null;
}

export function checkName(name: string): void {
  if (RESERVED.has(name.toLowerCase())) throw new Error(`browser "${name}" is reserved. Leave browser out to use the user's Chrome, or pick another name for a headless one.`);
  if (!NAME.test(name)) throw new Error("browser must be a name such as qa: a letter, then up to 31 letters, digits, - or _.");
}

function playwrightKey(key: string): string {
  const { def, modifiers } = parseKey(key);
  const held = ["Alt", "Control", "Meta", "Shift"].filter((_, bit) => modifiers & (1 << bit));
  return [...held, def.key === " " ? "Space" : def.key].join("+");
}

function brief(value: unknown): string {
  const text = String(value);
  return text.length > ECHO_CHARS ? `${cut(text, ECHO_CHARS)}…` : text;
}

function blockedBy({ dialog }: TabState, outcome: string): Error {
  return new Error(`A dialog is open${dialog ? ` (${dialog.type}: ${JSON.stringify(brief(dialog.message))})` : ""}, so ${outcome}. Answer it with the dialog action.`);
}

function named(fields: Fields): string {
  if (fields.ref) return brief(fields.ref);
  if (fields.selector) return brief(fields.selector);
  return fields.x !== undefined ? `at ${fields.x}, ${fields.y}` : "the focused element";
}

export class HeadlessBrowsers {
  private readonly names = new Map<string, Entry>();
  private readonly ended = new Map<string, string>();
  private readonly queue = new KeyedQueue();
  private readonly histories = new Map<string, PageHistory>();
  private engine: Engine | null = null;

  constructor(private readonly options: { idleMs?: number; executablePath?: string } = {}) {}

  list(): string[] {
    return [...this.names.keys()];
  }

  async open(name: string, fields: Fields, signal?: AbortSignal): Promise<Result> {
    return this.opening(name, fields, signal, (tabs, tab, landed) => this.page(tabs, name, tab, fields, undefined, landed));
  }

  async batch(at: { refId: string } | { name: string; fields: Fields }, work: (refId: string, perform: Perform, opened?: Result) => Promise<void>, signal?: AbortSignal): Promise<void> {
    if ("refId" in at) {
      const { name, tab } = parseHeadlessRef(at.refId)!;
      return this.use(name, (tabs) => this.queue.run(at.refId, () => work(at.refId, (action, fields) => this.perform(tabs, name, tab, action, fields))));
    }
    const { name, fields } = at;
    return this.opening(name, fields, signal, (tabs, tab, landed) =>
      work(`${name}/${tab}`, (action, given) => this.perform(tabs, name, tab, action, given), this.landed(name, landed, `Opened ${brief(fields.url)}`)));
  }

  private async opening<T>(name: string, fields: Fields, signal: AbortSignal | undefined, work: (tabs: Tabs, tab: string, landed: Landed) => Promise<T>): Promise<T> {
    checkName(name);
    const entry = this.enter(name);
    return this.use(name, async (tabs) => {
      let tab: string | undefined;
      try {
        await this.started().chrome.launch();
        signal?.throwIfAborted();
        const opened = (await tabs.open({ owner: name })).tab;
        tab = opened;
        signal?.throwIfAborted();
        return await this.queue.run(`${name}/${opened}`, async () => {
          const landed = await tabs.navigate({ owner: name, tab: opened, url: String(fields.url) });
          signal?.throwIfAborted();
          entry.opened = true;
          return work(tabs, opened, landed);
        });
      } catch (error) {
        if (tab) await tabs.close({ owner: name, tab }).catch(() => {});
        throw error;
      }
    });
  }

  async tabs(name: string): Promise<Array<Record<string, unknown>>> {
    return this.use(name, async (tabs) =>
      (await tabs.list({ owner: name })).tabs.map(({ tab, title, url }) => ({ ref_id: `${name}/${tab}`, title, url })));
  }

  async run(action: string, refId: string, fields: Fields, signal?: AbortSignal): Promise<Result> {
    const { name, tab } = parseHeadlessRef(refId)!;
    return this.use(name, (tabs) => this.queue.run(refId, () => {
      signal?.throwIfAborted();
      return this.perform(tabs, name, tab, action, fields);
    }));
  }

  async close(name: string, why?: string): Promise<void> {
    const entry = this.names.get(name);
    if (!entry || !this.engine) return;
    clearTimeout(entry.timer);
    this.names.delete(name);
    for (const refId of this.histories.keys()) if (refId.startsWith(`${name}/`)) this.histories.delete(refId);
    this.ended.set(name, why ?? `Headless browser "${name}" was closed.`);
    const { chrome, tabs, dir } = this.engine;
    if (this.names.size > 0) {
      try {
        await tabs.closeOwner({ owner: name });
      } catch (error) {
        if (this.engine?.tabs === tabs && !this.names.has(name)) {
          this.names.set(name, entry);
          this.ended.delete(name);
          this.rest(name, entry);
        }
        throw error;
      }
      return;
    }
    this.engine = null;
    await tabs.closeOwner({ owner: name }).catch(() => {});
    await chrome.close();
    rmSync(dir, { recursive: true, force: true });
  }

  async closeAll(): Promise<void> {
    await Promise.all(this.list().map((name) => this.close(name)));
  }

  private enter(name: string): Entry {
    const known = this.names.get(name);
    if (known) return known;
    const entry: Entry = { calls: 0, opened: false };
    this.names.set(name, entry);
    this.ended.delete(name);
    return entry;
  }

  private started(): Engine {
    if (this.engine) return this.engine;
    const dir = join(tmpdir(), `agent-hands-browsers-${randomUUID()}`);
    const chrome = new Chrome({
      dir,
      executablePath: this.options.executablePath,
      disconnected: () => {
        tabs.forget();
        if (this.engine?.chrome !== chrome) return;
        this.engine = null;
        rmSync(dir, { recursive: true, force: true });
        for (const [name, entry] of this.names) {
          clearTimeout(entry.timer);
          this.ended.set(name, `Headless browser "${name}" was lost because Chrome stopped. Its tabs and cookies are gone.`);
        }
        this.names.clear();
        this.histories.clear();
      },
    });
    const tabs = new Tabs({ browser: chrome, output: new Output(join(dir, "out")) });
    this.engine = { chrome, tabs, dir };
    return this.engine;
  }

  private async use<T>(name: string, work: (tabs: Tabs) => Promise<T>): Promise<T> {
    const entry = this.names.get(name);
    if (!entry) {
      throw new Error(`${this.ended.get(name) ?? `No headless browser named "${name}" is open.`} Open a page in it with {"action":"open","browser":"${name}","url":"..."}.`);
    }
    clearTimeout(entry.timer);
    entry.calls++;
    try {
      return await work(this.started().tabs);
    } finally {
      entry.calls--;
      if (entry.calls === 0 && this.names.get(name) === entry) {
        if (entry.opened) this.rest(name, entry);
        else await this.close(name).catch(() => {});
      }
    }
  }

  private rest(name: string, entry: Entry): void {
    const idleMs = this.options.idleMs ?? IDLE_MS;
    entry.timer = setTimeout(() => {
      void this.close(name, `Headless browser "${name}" was closed after ${Math.round(idleMs / 60_000)} minutes without use. Its tabs and cookies are gone.`).catch(() => {});
    }, idleMs);
    entry.timer.unref();
  }

  private history(refId: string): PageHistory {
    const known = this.histories.get(refId);
    if (known) return known;
    const history = new PageHistory();
    this.histories.set(refId, history);
    return history;
  }

  private async read(tabs: Tabs, name: string, tab: string): Promise<{ state: TabState; page?: PageRead }> {
    const { snapshot, truncated, file, ...state } = await tabs.snapshot({ owner: name, tab, limit: WHOLE_RESULT_BYTES });
    if (snapshot === undefined) return { state };
    const lines = (truncated ? readFileSync(file!, "utf8") : snapshot).split("\n").filter(Boolean)
      .map((text) => ({
        text: text.length > LINE_CHARS ? `${cut(text, LINE_CHARS)}… (cut; use the text action)` : text,
        // The page itself is marked active only while nothing in it has the focus.
        compare: text.replace(/^- generic \[active\]/, "- generic"),
      }));
    return { state, page: { title: state.title, url: state.url, lines } };
  }

  private async page(tabs: Tabs, name: string, tab: string, fields: Fields, pattern?: string, landed?: Landed): Promise<Result> {
    const { state, page } = await this.read(tabs, name, tab);
    if (!page) {
      if (!landed) throw blockedBy(state, "the page cannot be read");
      return this.landed(name, { ...landed, ...state }, "A dialog is open, so the page cannot be read. Answer it with the dialog action.");
    }
    const refId = `${name}/${tab}`;
    return renderSnapshot(showPage(refId, page, {
      history: this.history(refId),
      since: fields.since as string | undefined,
      pattern,
      lineno: fields.lineno as number | undefined,
      responseLength: fields.response_length as string | undefined,
      landed: this.arrival(name, landed),
    }));
  }

  private async observed(tabs: Tabs, name: string, tab: string, action: string, fields: Fields): Promise<Result> {
    const refId = `${name}/${tab}`;
    const history = this.history(refId);
    if (!history.latest) {
      const { page } = await this.read(tabs, name, tab);
      if (page) history.add(page.lines);
    }
    const since = history.latest;
    const outcome = await this.carryOut(tabs, name, tab, action, fields) as Record<string, unknown>;
    if (outcome.closed || outcome.dialog) return outcome;
    try {
      const { state, page } = await this.read(tabs, name, tab);
      if (!page) return { ...outcome, dialog: state.dialog };
      const { settled, opened, opened_more, result } = outcome as Arrival & { result: string };
      return renderSnapshot(showPage(refId, page, { history, since, landed: { settled, opened, opened_more, result } }));
    } catch (error) {
      return { ...outcome, changes: `The page could not be read afterwards: ${error instanceof Error ? error.message : String(error)}` };
    }
  }

  private answer(name: string, state: TabState, more: Record<string, unknown>): Record<string, unknown> {
    const { tab, url, title, dialog } = state;
    return { ref_id: `${name}/${tab}`, ...more, url, title, ...(dialog ? { dialog } : {}) };
  }

  private arrival(name: string, state?: Reached): Arrival {
    return {
      ...(state?.status ? { status: state.status } : {}),
      ...(state?.settled === false ? { settled: false as const } : {}),
      ...(state?.opened ? { opened: state.opened.map(({ tab, url }) => ({ ref_id: `${name}/${tab}`, url })) } : {}),
      ...(state?.openedMore ? { opened_more: state.openedMore } : {}),
    };
  }

  private landed(name: string, state: Reached, result: string): Record<string, unknown> {
    return this.answer(name, state, { result, ...this.arrival(name, state) });
  }

  private async act(tabs: Tabs, name: string, action: Omit<Action, "owner">, done: string): Promise<Result> {
    const outcome = await tabs.act({ owner: name, ...action });
    if (outcome.closed) return { ref_id: `${name}/${outcome.tab}`, result: `${done}. The page closed its own tab.`, closed: true };
    return this.landed(name, outcome, done);
  }

  private async evaluated(tabs: Tabs, at: { owner: string; tab: string }, expression: string, ref?: string, timeoutMs?: number): Promise<{ state: TabState; value: string }> {
    const { result, ...state } = await tabs.evaluate({ ...at, limit: WHOLE_RESULT_BYTES, expression, ref, timeoutMs });
    if (result === undefined) throw blockedBy(state, "the script did not finish");
    return { state, value: result };
  }

  private perform(tabs: Tabs, name: string, tab: string, action: string, fields: Fields): Promise<Result> {
    return fields.observe === true ? this.observed(tabs, name, tab, action, fields) : this.carryOut(tabs, name, tab, action, fields);
  }

  private async carryOut(tabs: Tabs, name: string, tab: string, action: string, fields: Fields): Promise<Result> {
    const at = { owner: name, tab };
    const part = { ref: fields.ref as string | undefined, selector: fields.selector as string | undefined };
    const point = { x: fields.x as number | undefined, y: fields.y as number | undefined };
    const text = fields.text as string | undefined;
    const refId = `${name}/${tab}`;
    switch (action) {
      case "open":
        return this.page(tabs, name, tab, fields);
      case "find":
        if (typeof fields.pattern !== "string" || !fields.pattern) throw new Error("find requires a pattern.");
        return this.page(tabs, name, tab, fields, fields.pattern);
      case "click":
        return this.act(tabs, name, { tab, kind: "click", ...part, ...point }, `Clicked ${named(fields)}`);
      case "hover":
        return this.act(tabs, name, { tab, kind: "hover", ...part, ...point }, `Pointer over ${named(fields)}`);
      case "type":
        if (typeof text !== "string") throw new Error("type requires text.");
        return this.act(tabs, name, { tab, kind: "type", ...part, text }, `Typed ${text.length} characters into ${named(fields)}`);
      case "press_key":
        return this.act(tabs, name, { tab, kind: "press", ...part, key: playwrightKey(String(fields.key ?? "")) }, `Pressed ${brief(fields.key)}`);
      case "select":
        return this.act(tabs, name, { tab, kind: "select", ...part, values: fields.values as string[] }, `Selected in ${named(fields)}`);
      case "drag":
        return this.act(tabs, name, { tab, kind: "drag", ...part, target: fields.target as string }, `Dragged ${named(fields)} to ${brief(fields.target)}`);
      case "upload":
        return this.act(tabs, name, { tab, kind: "upload", ...part, files: fields.files as string[] }, `Set files on ${named(fields)}`);
      case "scroll": {
        const { tab: _, url, title, dialog, ...result } = await tabs.scroll({ ...at, ref: part.ref, to: fields.to as "top" | "bottom" | undefined, by: fields.by as number | undefined });
        return this.answer(name, { tab, url, title, dialog }, result);
      }
      case "navigate": {
        const state = await tabs.navigate({ ...at, url: String(fields.url ?? "") });
        return this.landed(name, state, `Navigated to ${brief(fields.url)}`);
      }
      case "wait": {
        const state = await tabs.wait({
          ...at, ...part, text,
          url: fields.url as string | undefined,
          expression: fields.expression as string | undefined,
          ms: fields.ms as number | undefined,
          timeoutMs: fields.timeout_ms as number | undefined,
        });
        if (state.dialog) throw blockedBy(state, "the wait ended early");
        return this.answer(name, state, { result: "Done waiting." });
      }
      case "dialog": {
        const outcome = await tabs.dialog({ ...at, accept: fields.accept === true, text });
        if (outcome.closed) return { ref_id: refId, result: "Dialog answered. The page closed its own tab.", closed: true };
        return this.landed(name, outcome, fields.accept === true ? "Dialog accepted." : "Dialog dismissed.");
      }
      case "resize": {
        const state = await tabs.resize({ ...at, width: fields.width as number, height: fields.height as number });
        return this.answer(name, state, { result: `Resized to ${fields.width} by ${fields.height}` });
      }
      case "screenshot": {
        const shot = await tabs.screenshot({ ...at, ...part, fullPage: fields.full_page === true });
        if (!shot.file) throw blockedBy(shot, "no screenshot was taken");
        const file = await saveScreenshot(await readFile(shot.file), refId, undefined, "png");
        return { ref_id: refId, file, width: shot.width, height: shot.height, dpr: 1, coordinates: "CSS pixels" };
      }
      case "text": {
        const { text: body, ...state } = await tabs.text({ ...at, ...part, limit: WHOLE_RESULT_BYTES });
        if (body === undefined) throw blockedBy(state, "the text cannot be read");
        return this.answer(name, state, await storedResult("text", body));
      }
      case "links": {
        const { links, ...state } = await tabs.links({ ...at, ...part, limit: WHOLE_RESULT_BYTES });
        if (links === undefined) throw blockedBy(state, "the links cannot be read");
        return this.answer(name, state, await storedResult("links", links));
      }
      case "console": {
        const { console: body, entries, dropped, ...state } = await tabs.console({ ...at, limit: WHOLE_RESULT_BYTES, errors: fields.errors === true, clear: fields.clear === true });
        return this.answer(name, state, { entries, ...(dropped ? { dropped } : {}), ...await storedResult("console", body) });
      }
      case "evaluate": {
        const { value } = await this.evaluated(tabs, at, String(fields.expression ?? ""), part.ref, fields.timeout_ms as number | undefined);
        return { ref_id: refId, ...await storedResult("value", value) };
      }
      case "html": {
        const { value } = part.ref
          ? await this.evaluated(tabs, at, "element => element.outerHTML", part.ref)
          : await this.evaluated(tabs, at, part.selector
            ? `document.querySelector(${JSON.stringify(part.selector)})?.outerHTML ?? ""`
            : "document.documentElement.outerHTML");
        if (part.selector && value === "") throw new Error(`nothing on the page matches ${JSON.stringify(part.selector)}`);
        return { ref_id: refId, ...await storedResult("html", value) };
      }
      case "network": {
        const { value } = await this.evaluated(tabs, at, NETWORK_EXPRESSION);
        return { ref_id: refId, ...await storedResult("network", formatNetwork(value)) };
      }
      case "close":
        await tabs.close(at);
        this.histories.delete(refId);
        return { ref_id: refId, result: "Tab closed." };
      default:
        throw new Error(`Unhandled action: ${action}`);
    }
  }
}
