import { comparedWith, earlierScreenshot } from "./compare-images.js";
import { filmStrip } from "./film.js";
import { checked, layoutScript, type Layout } from "./layout.js";
import { accessibilityScript, speedScript, type Accessibility, type Speed } from "./page-checks.js";
import { bySelector, describeElement } from "./naming.js";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { cut } from "../kernel/cut.js";
import type { Action, Download, Landed, Reached, Tabs, TabState } from "@zmerchant/browser-tabs";
import { playwrightKey } from "./keys.js";
import { saveScreenshot, storedResult } from "./artifacts.js";
import { PageHistory, type PageRead } from "./page-history.js";
import { renderSnapshot, showPage } from "./snapshot.js";

const WHOLE_RESULT_BYTES = 64 << 20;
const LINE_CHARS = 2_000;
const ECHO_CHARS = 300;
const SCRIPT_MS = 5 * 60_000;
const MAX_SCRIPT_MS = 60 * 60_000;
const SCRIPT_ERROR_CHARS = 6_000;
const LOAD_ALL_MS = 5 * 60_000;
const RAW_DOMAINS = new Set(["DOM", "CSS", "DOMDebugger", "DOMSnapshot", "Overlay", "Page", "Runtime", "Network", "Emulation", "Input", "Performance", "Accessibility", "Animation"]);

type Page = ReturnType<Tabs["page"]>;
export type Fields = Record<string, unknown>;
export type Result = Record<string, unknown> | string;
type Arrival = { status?: number; settled?: false; opened?: Array<{ ref_id: string; url: string }>; opened_more?: number; downloads?: Download[] };

export function brief(value: unknown): string {
  const text = String(value);
  return text.length > ECHO_CHARS ? `${cut(text, ECHO_CHARS)}…` : text;
}

function blockedBy({ dialog }: TabState, outcome: string): Error {
  return new Error(`A dialog is open${dialog ? ` (${dialog.type}: ${JSON.stringify(brief(dialog.message))})` : ""}, so ${outcome}. Answer it with the dialog action.`);
}

function named(fields: Fields): string {
  const element = describeElement(fields);
  if (element) return brief(element);
  return fields.x !== undefined ? `at ${fields.x}, ${fields.y}` : "the focused element";
}

export class PageActions {
  private readonly histories = new Map<string, PageHistory>();
  private readonly sessions = new WeakMap<Page, ReturnType<ReturnType<Page["context"]>["newCDPSession"]>>();

  constructor(private readonly tabs: Tabs, private readonly owner: string, private readonly refOf: (tab: string) => string | Promise<string>) {}

  forget(refId: string): void {
    this.histories.delete(refId);
  }

  private async raw(at: { owner: string; tab: string }, method: string, params: Fields = {}): Promise<unknown> {
    const domain = method.split(".")[0];
    if (!RAW_DOMAINS.has(domain)) throw new Error(`raw takes a CDP method in one of ${[...RAW_DOMAINS].sort().join(", ")}.`);
    const { value, ...state } = await this.tabs.use(at, async (page) => {
      const known = this.sessions.get(page) ?? page.context().newCDPSession(page);
      this.sessions.set(page, known);
      const session = await known;
      return await session.send(method as "Runtime.evaluate", params as never) as unknown;
    });
    if (value === undefined && !state.closed) throw blockedBy(state, "the command did not finish");
    return value ?? {};
  }

  private async loadAll(at: { owner: string; tab: string }, selector: string | undefined, interval = 1500, signal?: AbortSignal): Promise<Result> {
    if (!selector) throw new Error("load_all requires a selector, or role, label or test_id.");
    const deadline = Date.now() + LOAD_ALL_MS;
    for (let clicks = 0; ; clicks++) {
      signal?.throwIfAborted();
      const { value: found, ...state } = await this.tabs.use(at, async (page) => {
        const button = page.locator(selector).first();
        if (await button.count() === 0) return false;
        await button.evaluate((element) => {
          element.scrollIntoView({ block: "center" });
          (element as HTMLElement).click();
        });
        return true;
      });
      if (state.closed) return { ref_id: await this.refOf(at.tab), result: `Clicked ${clicks + 1} times. The page closed its own tab.`, closed: true };
      if (state.dialog) throw blockedBy(state, `loading stopped after ${clicks} clicks`);
      if (!found) return this.landed(state, `Clicked ${clicks} times. Stopped: element disappeared.`);
      if (Date.now() >= deadline) return this.landed(state, `Clicked ${clicks + 1} times. Stopped: 5-minute deadline reached.`);
      await pause(Math.min(Math.max(interval, 0), 60_000), undefined, { signal });
    }
  }

  private history(refId: string): PageHistory {
    const known = this.histories.get(refId);
    if (known) return known;
    const history = new PageHistory();
    this.histories.set(refId, history);
    return history;
  }

  private async read(tab: string): Promise<{ state: TabState; page?: PageRead }> {
    const { snapshot, truncated, file, ...state } = await this.tabs.snapshot({ owner: this.owner, tab, limit: WHOLE_RESULT_BYTES });
    if (snapshot === undefined) return { state };
    const lines = (truncated ? readFileSync(file!, "utf8") : snapshot).split("\n").filter(Boolean)
      .map((text) => ({
        text: text.length > LINE_CHARS ? `${cut(text, LINE_CHARS)}… (cut; use the text action)` : text,
        // The page itself is marked active only while nothing in it has the focus.
        compare: text.replace(/^- generic \[active\]/, "- generic"),
      }));
    return { state, page: { title: state.title, url: state.url, lines } };
  }

  async page(tab: string, fields: Fields, pattern?: string, landed?: Landed): Promise<Result> {
    const { state, page } = await this.read(tab);
    if (!page) {
      if (!landed) throw blockedBy(state, "the page cannot be read");
      return this.landed({ ...landed, ...state }, "A dialog is open, so the page cannot be read. Answer it with the dialog action.");
    }
    const refId = await this.refOf(tab);
    return renderSnapshot(showPage(refId, page, {
      history: this.history(refId),
      since: fields.since as string | undefined,
      pattern,
      lineno: fields.lineno as number | undefined,
      responseLength: fields.response_length as string | undefined,
      landed: await this.arrival(landed),
    }));
  }

  private async observed(tab: string, action: string, fields: Fields, signal?: AbortSignal): Promise<Result> {
    const refId = await this.refOf(tab);
    const history = this.history(refId);
    const arriving = action === "navigate";
    if (!arriving && !history.latest) {
      const { page } = await this.read(tab);
      if (page) history.add(page.lines);
    }
    const since = arriving ? undefined : history.latest;
    const outcome = await this.carryOut(tab, action, fields, signal) as Record<string, unknown>;
    if (outcome.closed || outcome.dialog) return outcome;
    try {
      const { state, page } = await this.read(tab);
      if (!page) return { ...outcome, dialog: state.dialog };
      const { status, settled, opened, opened_more, downloads, result } = outcome as Arrival & { result: string };
      return renderSnapshot(showPage(refId, page, { history, since, landed: { status, settled, opened, opened_more, downloads, result } }));
    } catch (error) {
      return { ...outcome, changes: `The page could not be read afterwards: ${error instanceof Error ? error.message : String(error)}` };
    }
  }

  private async answer(state: TabState, more: Record<string, unknown>): Promise<Record<string, unknown>> {
    const { tab, url, title, dialog } = state;
    return { ref_id: await this.refOf(tab), ...more, url, title, ...(dialog ? { dialog } : {}) };
  }

  private async arrival(state?: Reached): Promise<Arrival> {
    return {
      ...(state?.status ? { status: state.status } : {}),
      ...(state?.settled === false ? { settled: false as const } : {}),
      ...(state?.opened ? { opened: await Promise.all(state.opened.map(async ({ tab, url }) => ({ ref_id: await this.refOf(tab), url }))) } : {}),
      ...(state?.openedMore ? { opened_more: state.openedMore } : {}),
      ...(state?.downloads ? { downloads: state.downloads } : {}),
    };
  }

  async landed(state: Reached, result: string): Promise<Record<string, unknown>> {
    return this.answer(state, { result, ...await this.arrival(state) });
  }

  private async act(action: Omit<Action, "owner">, done: string): Promise<Result> {
    const outcome = await this.tabs.act({ owner: this.owner, ...action });
    if (outcome.closed) return { ref_id: await this.refOf(outcome.tab), result: `${done}. The page closed its own tab.`, closed: true };
    return this.landed(outcome, done);
  }

  private async evaluated(at: { owner: string; tab: string }, expression: string, part: { ref?: string; selector?: string } = {}, timeoutMs?: number): Promise<{ state: TabState; value: string }> {
    const { result, ...state } = await this.tabs.evaluate({ ...at, limit: WHOLE_RESULT_BYTES, expression, ...part, timeoutMs });
    if (result === undefined) throw blockedBy(state, "the script did not finish");
    return { state, value: result };
  }

  perform(tab: string, action: string, fields: Fields, signal?: AbortSignal): Promise<Result> {
    return fields.observe === true ? this.observed(tab, action, fields, signal) : this.carryOut(tab, action, fields, signal);
  }

  private async carryOut(tab: string, action: string, fields: Fields, signal?: AbortSignal): Promise<Result> {
    const at = { owner: this.owner, tab };
    const part = { ref: fields.ref as string | undefined, selector: bySelector(fields).selector as string | undefined };
    const point = { x: fields.x as number | undefined, y: fields.y as number | undefined };
    const text = fields.text as string | undefined;
    const refId = await this.refOf(tab);
    switch (action) {
      case "open":
        return this.page(tab, fields);
      case "find":
        if (typeof fields.pattern !== "string" || !fields.pattern) throw new Error("find requires a pattern.");
        return this.page(tab, fields, fields.pattern);
      case "click":
        return this.act({ tab, kind: "click", ...part, ...point }, `Clicked ${named(fields)}`);
      case "hover":
        return this.act({ tab, kind: "hover", ...part, ...point }, `Pointer over ${named(fields)}`);
      case "type":
        if (typeof text !== "string") throw new Error("type requires text.");
        return this.act({ tab, kind: "type", ...part, text }, `Typed ${text.length} characters into ${named(fields)}`);
      case "press_key":
        return this.act({ tab, kind: "press", ...part, key: playwrightKey(String(fields.key ?? "")) }, `Pressed ${brief(fields.key)}`);
      case "select":
        return this.act({ tab, kind: "select", ...part, values: fields.values as string[] }, `Selected in ${named(fields)}`);
      case "drag":
        return this.act({ tab, kind: "drag", ...part, target: fields.target as string }, `Dragged ${named(fields)} to ${brief(fields.target)}`);
      case "upload":
        return this.act({ tab, kind: "upload", ...part, files: fields.files as string[] }, `Set files on ${named(fields)}`);
      case "scroll": {
        const { tab: _, url, title, dialog, ...result } = await this.tabs.scroll({ ...at, ...part, to: fields.to as "top" | "bottom" | undefined, by: fields.by as number | undefined });
        return this.answer({ tab, url, title, dialog }, result);
      }
      case "navigate": {
        const state = await this.tabs.navigate({ ...at, url: String(fields.url ?? "") });
        return this.landed(state, `Navigated to ${brief(fields.url)}`);
      }
      case "wait": {
        const state = await this.tabs.wait({
          ...at, ...part, text,
          url: fields.url as string | undefined,
          expression: fields.expression as string | undefined,
          ms: fields.ms as number | undefined,
          timeoutMs: fields.timeout_ms as number | undefined,
        });
        if (state.dialog) throw blockedBy(state, "the wait ended early");
        return this.answer(state, { result: "Done waiting." });
      }
      case "dialog": {
        const outcome = await this.tabs.dialog({ ...at, accept: fields.accept === true, text });
        if (outcome.closed) return { ref_id: refId, result: "Dialog answered. The page closed its own tab.", closed: true };
        return this.landed(outcome, fields.accept === true ? "Dialog accepted." : "Dialog dismissed.");
      }
      case "resize": {
        const state = await this.tabs.resize({ ...at, width: fields.width as number, height: fields.height as number });
        return this.answer(state, { result: `Resized to ${fields.width} by ${fields.height}` });
      }
      case "emulate": {
        const { device, viewport, network, cpu, ...state } = await this.tabs.emulate({ ...at, device: fields.device as string | undefined, network: fields.network as string | undefined, cpu: fields.cpu as number | undefined });
        const parts = [device && `${device}, ${viewport!.width} by ${viewport!.height}`, network && `network ${network}`, cpu && `processor ${cpu} times slower`].filter(Boolean);
        return this.answer(state, { result: parts.length > 0 ? `Now: ${parts.join("; ")}` : "Back to a normal desktop page." });
      }
      case "screenshot": {
        const before = fields.compare === undefined ? undefined : await earlierScreenshot(resolve(String(fields.from ?? ""), String(fields.compare)));
        const shot = await this.tabs.screenshot({ ...at, ...part, fullPage: fields.full_page === true, scale: "css" });
        if (!shot.file) throw blockedBy(shot, "no screenshot was taken");
        const image = await readFile(shot.file);
        const file = await saveScreenshot(image, refId, undefined, "png");
        const compared = before === undefined ? {} : await comparedWith(before, image, fields.max_changed as number | undefined, (marked) => saveScreenshot(marked, refId, undefined, "png"));
        return { ref_id: refId, file, ...compared, width: shot.width, height: shot.height, dpr: 1, coordinates: "CSS pixels" };
      }
      case "text": {
        const { text: body, ...state } = await this.tabs.text({ ...at, ...part, limit: WHOLE_RESULT_BYTES });
        if (body === undefined) throw blockedBy(state, "the text cannot be read");
        return this.answer(state, await storedResult("text", body));
      }
      case "links": {
        const { links, ...state } = await this.tabs.links({ ...at, ...part, limit: WHOLE_RESULT_BYTES });
        if (links === undefined) throw blockedBy(state, "the links cannot be read");
        return this.answer(state, await storedResult("links", links));
      }
      case "console": {
        const { console: body, entries, dropped, ...state } = await this.tabs.console({ ...at, limit: WHOLE_RESULT_BYTES, errors: fields.errors === true, clear: fields.clear === true });
        return this.answer(state, { entries, ...(dropped ? { dropped } : {}), ...await storedResult("console", body) });
      }
      case "evaluate": {
        const { value } = await this.evaluated(at, String(fields.expression ?? ""), part, fields.timeout_ms as number | undefined);
        return { ref_id: refId, ...await storedResult("value", value) };
      }
      case "film": {
        const { frames, ...state } = await this.tabs.film({ ...at, ...part, ms: fields.ms as number | undefined, frames: fields.frames as number | undefined });
        if (frames.length === 0) throw new Error("The page closed or opened a dialog before the first picture.");
        const { image, ...strip } = filmStrip(frames);
        const film = { file: await saveScreenshot(image, refId, undefined, "png"), ...strip };
        return state.closed ? { ref_id: refId, ...film, closed: true } : { ...await this.landed(state, "Filmed"), ...film };
      }
      case "layout": {
        const { result, ...state } = await this.tabs.evaluate({ ...at, ...part, limit: WHOLE_RESULT_BYTES, expression: layoutScript, json: true });
        if (result === undefined) throw blockedBy(state, "the layout cannot be read");
        return { ref_id: refId, ...checked("layout", JSON.parse(result) as Layout, fields.strict === true) };
      }
      case "accessibility": case "speed": {
        const { result, ...state } = await this.tabs.evaluate({ ...at, ...part, limit: WHOLE_RESULT_BYTES, expression: action === "speed" ? speedScript : accessibilityScript(), json: true });
        if (result === undefined) throw blockedBy(state, "the page cannot be checked");
        return { ref_id: refId, ...checked(action, JSON.parse(result) as Accessibility | Speed, fields.strict === true) };
      }
      case "script": {
        const file = String(fields.file);
        const line = fields.until_line as number | undefined;
        const timeoutMs = Math.min(Math.max(fields.timeout_ms as number | undefined ?? SCRIPT_MS, 1), MAX_SCRIPT_MS);
        const { ran: { output, code, ended }, ...state } = await this.tabs.runFile({
          ...at, file, timeoutMs, signal, untilLine: line, args: fields.args as string[] | undefined,
          cwd: fields.cwd as string | undefined, env: fields.env as Record<string, string> | undefined,
        });
        const name = basename(file);
        if (ended === "timeout" || ended === "aborted" || !ended && code !== 0) {
          const why = ended === "timeout" ? `did not finish in ${timeoutMs / 1000} s and was ended` : ended === "aborted" ? "was stopped" : "failed";
          const wrongBrowser = /This session is Chrome, not [^\n]*/.exec(output)?.[0];
          throw new Error(`${name} ${why}.${wrongBrowser ? ` ${wrongBrowser}` : ""}${output ? `\n${output.length > SCRIPT_ERROR_CHARS ? "…" : ""}${output.slice(-SCRIPT_ERROR_CHARS)}` : ""}`);
        }
        const done = ended === "stopped" ? `Stopped ${name} before line ${line}. The tab is as the script left it.` : `Ran ${name}${line === undefined ? "" : `, which never reached line ${line}`}`;
        const printed = await storedResult("output", output);
        if (state.closed) return { ref_id: refId, result: `${done}. The page closed its own tab.`, closed: true, ...printed };
        return { ...await this.landed(state, done), ...printed };
      }
      case "html": {
        if (part.selector) {
          const { value, ...state } = await this.tabs.use(at, async (page) => {
            const element = page.locator(part.selector!).first();
            return await element.count() === 0 ? "" : await element.evaluate((found) => found.outerHTML);
          });
          if (value === "") throw new Error(`nothing on the page matches ${fields.selector ? JSON.stringify(named(fields)) : named(fields)}`);
          if (value === undefined) throw blockedBy(state as TabState, "the page cannot be read");
          return { ref_id: refId, ...await storedResult("html", value) };
        }
        const { value } = await this.evaluated(at, part.ref ? "element => element.outerHTML" : "document.documentElement.outerHTML", part);
        return { ref_id: refId, ...await storedResult("html", value) };
      }
      case "downloads": {
        const { downloads } = await this.tabs.downloads({ ...at, id: fields.download as string | undefined });
        return { ref_id: refId, downloads };
      }
      case "network": {
        if (fields.request !== undefined) {
          const { request, requestFile, body, missing, file, bytes, ...state } = await this.tabs.request({ ...at, limit: WHOLE_RESULT_BYTES, id: String(fields.request), secrets: fields.secrets === true });
          return this.answer(state, { request: requestFile ? `${request}\nAll of it is in ${requestFile}` : request, ...(missing ? { missing } : body === undefined ? { file, bytes } : await storedResult("network", body)) });
        }
        const { requests, entries, dropped, ...state } = await this.tabs.requests({ ...at, limit: WHOLE_RESULT_BYTES, filter: fields.filter as string | undefined, failed: fields.failed === true, clear: fields.clear === true });
        return this.answer(state, { entries, ...(dropped ? { dropped } : {}), ...await storedResult("network", requests) });
      }
      case "raw":
        return { ref_id: refId, ...await storedResult("raw", JSON.stringify(await this.raw(at, String(fields.method ?? ""), fields.params as Fields | undefined), null, 2)) };
      case "load_all":
        return this.loadAll(at, part.selector, fields.interval_ms as number | undefined, signal);
      case "close":
        await this.tabs.close(at);
        this.histories.delete(refId);
        return { ref_id: refId, result: "Tab closed." };
      default:
        throw new Error(`Unhandled action: ${action}`);
    }
  }
}
