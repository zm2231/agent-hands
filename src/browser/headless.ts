// Named headless browsers: one Chrome per agent-hands process, private cookies and tabs per name.

import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Chrome, Output, Tabs, type Landed } from "@zmerchant/browser-tabs";
import { KeyedQueue } from "./keyed-queue.js";
import { brief, PageActions, type Fields, type Result } from "./page-actions.js";
import { UserWindow } from "./user-window.js";
import type { Perform } from "./batch.js";

const IDLE_MS = 30 * 60_000;
const NAME = /^[a-z][a-z0-9_-]{0,31}$/i;
const RESERVED = new Set(["user", "chrome", "default"]);

type Engine = { chrome: Chrome; tabs: Tabs; dir: string };
type Entry = { calls: number; opened: boolean; pages?: PageActions; timer?: ReturnType<typeof setTimeout> };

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

export class HeadlessBrowsers {
  private readonly names = new Map<string, Entry>();
  private readonly ended = new Map<string, string>();
  private readonly queue = new KeyedQueue();
  private engine: Engine | null = null;

  constructor(private readonly options: { idleMs?: number; executablePath?: string; hideWindow?: boolean } = {}) {}

  list(): string[] {
    return [...this.names.keys()];
  }

  async open(name: string, fields: Fields, signal?: AbortSignal): Promise<Result> {
    return this.opening(name, fields, signal, (pages, tab, landed) => pages.page(tab, fields, undefined, landed));
  }

  async batch(at: { refId: string } | { name: string; fields: Fields }, work: (refId: string, perform: Perform, opened?: Result) => Promise<void>, signal?: AbortSignal): Promise<void> {
    if ("refId" in at) {
      const { name, tab } = parseHeadlessRef(at.refId)!;
      return this.use(name, (_, pages) => this.queue.run(at.refId, () => work(at.refId, (action, fields) => pages.perform(tab, action, fields, signal))));
    }
    const { name, fields } = at;
    return this.opening(name, fields, signal, async (pages, tab, landed) =>
      work(`${name}/${tab}`, (action, given) => pages.perform(tab, action, given, signal), await pages.landed(landed, `Opened ${brief(fields.url)}`)));
  }

  private async opening<T>(name: string, fields: Fields, signal: AbortSignal | undefined, work: (pages: PageActions, tab: string, landed: Landed) => Promise<T>): Promise<T> {
    checkName(name);
    const entry = this.enter(name);
    return this.use(name, async (tabs, pages) => {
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
          return work(pages, opened, landed);
        });
      } catch (error) {
        if (tab) await tabs.close({ owner: name, tab }).catch(() => {});
        throw error;
      }
    });
  }

  async offerWindow(refId: string): Promise<UserWindow> {
    const { name, tab } = parseHeadlessRef(refId)!;
    const { executablePath, hideWindow } = this.options;
    return this.use(name, (tabs) => UserWindow.offer(tabs.page({ owner: name, tab }), { executablePath, headless: hideWindow }));
  }

  async tabs(name: string): Promise<Array<Record<string, unknown>>> {
    return this.use(name, async (tabs) =>
      (await tabs.list({ owner: name })).tabs.map(({ tab, title, url }) => ({ ref_id: `${name}/${tab}`, title, url })));
  }

  async run(action: string, refId: string, fields: Fields, signal?: AbortSignal): Promise<Result> {
    const { name, tab } = parseHeadlessRef(refId)!;
    return this.use(name, (_, pages) => this.queue.run(refId, () => {
      signal?.throwIfAborted();
      return pages.perform(tab, action, fields, signal);
    }));
  }

  async close(name: string, why?: string): Promise<void> {
    const entry = this.names.get(name);
    if (!entry || !this.engine) return;
    clearTimeout(entry.timer);
    this.names.delete(name);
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
      scripts: true,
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
      },
    });
    const tabs = new Tabs({ browser: chrome, output: new Output(join(dir, "out")) });
    this.engine = { chrome, tabs, dir };
    return this.engine;
  }

  private async use<T>(name: string, work: (tabs: Tabs, pages: PageActions) => Promise<T>): Promise<T> {
    const entry = this.names.get(name);
    if (!entry) {
      throw new Error(`${this.ended.get(name) ?? `No headless browser named "${name}" is open.`} Open a page in it with {"action":"open","browser":"${name}","url":"..."}.`);
    }
    clearTimeout(entry.timer);
    entry.calls++;
    try {
      const { tabs } = this.started();
      entry.pages ??= new PageActions(tabs, name, (tab) => `${name}/${tab}`);
      return await work(tabs, entry.pages);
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
}
