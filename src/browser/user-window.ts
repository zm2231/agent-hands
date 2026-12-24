import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { Chrome, Output, Tabs } from "@zmerchant/browser-tabs";
import { PageActions, type Fields } from "./page-actions.js";

const OWNER = "window";
const CHECK_LIMIT_MS = 500;
const LOAD_MS = 10_000;
const MOVE_MS = 30_000;

type Page = ReturnType<Tabs["page"]>;
type State = Awaited<ReturnType<ReturnType<Page["context"]>["storageState"]>>;
type Origin = State["origins"][number] & { indexedDB?: Array<{ name: string }> };
type Item = State["origins"][number]["localStorage"][number];
type Route = Parameters<Parameters<Page["route"]>[1]>[0];
type Opened = { before: State; chrome: Chrome; tabs: Tabs; tab: string; page: Page; dir: string };
export interface WindowOptions { executablePath?: string; headless?: boolean }

const stateOf = (page: Page) => page.context().storageState({ indexedDB: true });
const cookieKey = ({ name, domain, path }: State["cookies"][number]) => JSON.stringify([name, domain, path]);
const itemKey = ({ name }: { name: string }) => name;

export function withChanges<T>(now: T[], before: T[], after: T[], keyOf: (item: T) => string): T[] {
  const had = new Map(before.map((item) => [keyOf(item), item]));
  const has = new Map(after.map((item) => [keyOf(item), item]));
  const changed = after.filter((item) => !isDeepStrictEqual(item, had.get(keyOf(item))));
  const touched = new Set([...changed.map(keyOf), ...[...had.keys()].filter((key) => !has.has(key))]);
  return [...now.filter((item) => !touched.has(keyOf(item))), ...changed];
}

function originsWithChanges(now: State["origins"], before: State["origins"], after: State["origins"]): State["origins"] {
  const find = (all: State["origins"], origin: string) => all.find((entry) => entry.origin === origin);
  return [...new Set([...now, ...before, ...after].map(({ origin }) => origin))].map((origin) => {
    const [current, old, latest] = [now, before, after].map((all) => find(all, origin) as Origin | undefined);
    return {
      origin,
      localStorage: withChanges(current?.localStorage ?? [], old?.localStorage ?? [], latest?.localStorage ?? [], itemKey),
      indexedDB: withChanges(current?.indexedDB ?? [], old?.indexedDB ?? [], latest?.indexedDB ?? [], itemKey),
    };
  });
}

async function storeItems(page: Page, origin: string, before: Item[], after: Item[], still: () => void): Promise<void> {
  const set = withChanges([], before, after, itemKey);
  const gone = before.filter(({ name }) => !after.some((item) => item.name === name)).map(({ name }) => name);
  if (set.length + gone.length === 0) return;
  const blank = (route: Route) => route.fulfill({ contentType: "text/html", body: "" });
  await page.route("**/*", blank);
  try {
    await page.goto(origin, { waitUntil: "domcontentloaded", timeout: LOAD_MS });
    still();
    await page.evaluate(({ set, gone }) => {
      for (const { name, value } of set) localStorage.setItem(name, value);
      for (const name of gone) localStorage.removeItem(name);
    }, { set, gone });
  } finally {
    await page.unroute("**/*", blank);
  }
  still();
}

async function bringBack(before: State, from: Page, to: Page, still: () => void): Promise<void> {
  const after = await stateOf(from);
  still();
  const context = to.context();
  const kept = new Set(after.cookies.map(cookieKey));
  for (const cookie of before.cookies.filter((item) => !kept.has(cookieKey(item)))) {
    await context.clearCookies({ name: cookie.name, domain: cookie.domain, path: cookie.path });
    still();
  }
  const cookies = withChanges([], before.cookies, after.cookies, cookieKey);
  if (cookies.length > 0) await context.addCookies(cookies);
  still();
  const origins = [...new Set([...before.origins, ...after.origins].map(({ origin }) => origin))];
  const at = (state: State, origin: string) => state.origins.find((entry) => entry.origin === origin) as Origin | undefined;
  if (origins.some((origin) => !isDeepStrictEqual(at(before, origin)?.indexedDB ?? [], at(after, origin)?.indexedDB ?? []))) {
    // Only this can write IndexedDB, but it also empties file storage and virtual passkeys in the whole browser.
    const now = await stateOf(to);
    still();
    await context.setStorageState({ cookies: now.cookies, origins: originsWithChanges(now.origins, before.origins, after.origins) });
  } else {
    for (const origin of origins) await storeItems(to, origin, at(before, origin)?.localStorage ?? [], at(after, origin)?.localStorage ?? [], still);
  }
  still();
  await goThere(from, to, still);
}

async function goThere(from: Page, to: Page, still = () => {}): Promise<void> {
  const url = from.url();
  const kept = await from.evaluate(() => ({ ...sessionStorage })).catch(() => undefined);
  still();
  await to.goto(url, { waitUntil: "domcontentloaded", timeout: LOAD_MS });
  still();
  if (kept === undefined || isDeepStrictEqual(kept, await to.evaluate(() => ({ ...sessionStorage })))) return;
  still();
  await to.evaluate((entries) => {
    sessionStorage.clear();
    for (const [key, value] of Object.entries(entries)) sessionStorage.setItem(key, value as string);
  }, kept);
  still();
  await to.reload({ waitUntil: "domcontentloaded", timeout: LOAD_MS });
}

const answerPage = (text: string) => `<!doctype html><meta charset="utf-8"><title>agent-hands</title><p style="font: 16px system-ui; margin: 3em">${text}</p>`;

export class UserWindow {
  private opened?: Opened;
  private opening?: Promise<Opened>;
  private closed = false;

  private constructor(private readonly page: Page, private readonly options: WindowOptions, private readonly server: Server, readonly link: string) {}

  static async offer(page: Page, options: WindowOptions = {}): Promise<UserWindow> {
    const path = `/${randomBytes(24).toString("hex")}`;
    const server = createServer((request, response) => {
      response.setHeader("content-type", "text/html").setHeader("cache-control", "no-store");
      if (request.method !== "GET" || request.url !== path) return response.writeHead(404).end();
      void window.open().then(
        () => response.end(answerPage("The page is open in its own Chrome window. You can close this tab.")),
        () => response.writeHead(500).end(answerPage("The window could not be opened. Tell the agent.")),
      );
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    server.unref();
    const window = new UserWindow(page, options, server, `http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`);
    return window;
  }

  private async open(): Promise<Opened> {
    if (this.opened?.page.isClosed()) await this.shut();
    if (this.opened) return this.opened;
    return this.opening ??= this.start().finally(() => { this.opening = undefined; });
  }

  private async start(): Promise<Opened> {
    const dir = join(tmpdir(), `agent-hands-window-${randomUUID()}`);
    const chrome = new Chrome({ dir, headless: this.options.headless ?? false, executablePath: this.options.executablePath });
    try {
      const tabs = new Tabs({ browser: chrome, output: new Output(join(dir, "out")), context: () => ({ viewport: null }) });
      const { tab } = await tabs.open({ owner: OWNER });
      await chrome.browser?.contexts()[0]?.pages()[0]?.close();
      const page = tabs.page({ owner: OWNER, tab });
      const before = await stateOf(this.page);
      await page.context().setStorageState(before);
      await goThere(this.page, page);
      if (this.closed) throw new Error("The wait ended.");
      return this.opened = { before, chrome, tabs, tab, page, dir };
    } catch (error) {
      await chrome.close();
      rmSync(dir, { recursive: true, force: true });
      throw error;
    }
  }

  async finished(condition: Fields): Promise<boolean> {
    const { opened } = this;
    if (!opened) return false;
    if (opened.page.isClosed()) {
      await this.shut();
      return false;
    }
    const actions = new PageActions(opened.tabs, OWNER, (tab) => tab);
    if (!await actions.perform(opened.tab, "wait", { ...condition, timeout_ms: CHECK_LIMIT_MS }).then(() => true, () => false)) return false;
    let late = false;
    const still = () => { if (late) throw new Error("The login could not be brought back from the window in time."); };
    const moving = bringBack(opened.before, opened.page, this.page, still);
    await Promise.race([moving, pause(MOVE_MS, undefined, { ref: false }).then(async () => {
      late = true;
      await Promise.race([moving.catch(() => {}), pause(LOAD_MS, undefined, { ref: false })]);
      still();
    })]);
    return true;
  }

  private async shut(): Promise<void> {
    const { opened } = this;
    this.opened = undefined;
    if (!opened) return;
    await opened.chrome.close();
    rmSync(opened.dir, { recursive: true, force: true });
  }

  async close(): Promise<void> {
    this.closed = true;
    this.server.close();
    this.server.closeAllConnections();
    await this.opening?.catch(() => {});
    await this.shut();
  }
}
