import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { connect, Output, Tabs, type Landed } from "@zmerchant/browser-tabs";
import { cut } from "../kernel/cut.js";
import type { Bridge } from "./cdp/bridge.js";
import { KeyedQueue } from "./keyed-queue.js";
import { brief, PageActions, type Fields, type Result } from "./page-actions.js";

const OWNER = "user";
const IDLE_MS = 20 * 60_000;
const APPEAR_MS = 10_000;
const APPEAR_POLL_MS = 20;
const TABS_NAMED = 5;
const TITLE_CHARS = 50;
const LIST_MS = 2_000;

type Context = Awaited<ReturnType<typeof connect>>["context"];
type Page = ReturnType<Context["pages"]>[number];
type Claimed = { tab: string; timer?: ReturnType<typeof setTimeout> };

function withAdvice(message: string, url: string): string {
  const refused = message.includes('"Not allowed"');
  if (/^https?:/i.test(url) && !refused) return message;
  return `${refused ? `Chrome does not let agents work on ${brief(url)}` : message.replace(/\.+$/, "")}. The user's Chrome may refuse agents its own pages, its web store and anything but http and https; use a private browser for this one, with browser "qa".`;
}

export class UserChrome {
  readonly actions: PageActions;
  private readonly claimed = new Map<number, Claimed>();
  private readonly numbers = new Map<string, number>();
  private readonly targets = new WeakMap<Page, Promise<string>>();
  private readonly queue = new KeyedQueue();
  private readonly calls = new Set<{ tabId: number; stopped: boolean }>();

  private constructor(private readonly bridge: Bridge, private readonly context: Context, private readonly tabs: Tabs, private readonly dir: string, private readonly idleMs: number) {
    this.actions = new PageActions(tabs, OWNER, (tab) => this.refOf(tab));
  }

  static async connect(bridge: Bridge, options: { idleMs?: number; disconnected?: () => void } = {}): Promise<UserChrome> {
    const { browser, context, source } = await connect(bridge.url).catch(async (error) => {
      await bridge.close();
      throw error;
    });
    const dir = join(tmpdir(), `agent-hands-chrome-${randomUUID()}`);
    const chrome = new UserChrome(bridge, context, new Tabs({ browser: source, output: new Output(join(dir, "out")) }), dir, options.idleMs ?? IDLE_MS);
    bridge.onDownload = (tabId, download) => {
      const claimed = chrome.claimed.get(tabId);
      if (claimed && chrome.isOpen(claimed)) chrome.tabs.report({ owner: OWNER, tab: claimed.tab, download });
    };
    browser.once("disconnected", () => {
      chrome.ended();
      options.disconnected?.();
    });
    return chrome;
  }

  get claims(): number {
    return this.claimed.size;
  }

  list(): ReturnType<Bridge["list"]> {
    return this.bridge.list();
  }

  async tellUser(tabId: number, need: string): Promise<() => void> {
    await this.bridge.notify(tabId, need);
    return () => void this.bridge.notify(tabId).catch(() => {});
  }

  run(tabId: number, action: string, fields: Fields, signal?: AbortSignal): Promise<Result> {
    return this.hold(tabId, (tab) => {
      signal?.throwIfAborted();
      return this.perform(tabId, tab, action, fields, signal);
    });
  }

  async perform(tabId: number, tab: string, action: string, fields: Fields, signal?: AbortSignal): Promise<Result> {
    if (this.numbers.get(tab) !== tabId) throw new Error("The connection to this tab was closed before this ran.");
    return this.actions.perform(tab, action, fields, signal).catch((error: Error) => {
      const message = error.message.replaceAll(tab, String(tabId));
      throw new Error(action === "navigate" ? withAdvice(message, String(fields.url)) : message, { cause: error });
    });
  }

  hold<T>(tabId: number, work: (tab: string) => Promise<T>): Promise<T> {
    const call = { tabId, stopped: false };
    this.calls.add(call);
    const refuseAfterStop = () => {
      if (call.stopped) throw new Error("The tab was let go before this ran.");
    };
    return this.queue.run(String(tabId), async () => {
      refuseAfterStop();
      const claimed = await this.claim(tabId);
      try {
        refuseAfterStop();
      } catch (error) {
        await this.letGo(tabId).catch(() => {});
        throw error;
      }
      clearTimeout(claimed.timer);
      try {
        return await work(claimed.tab);
      } finally {
        if (this.isOpen(claimed)) this.rest(tabId, claimed);
        else if (this.claimed.get(tabId) === claimed) this.drop(tabId, claimed);
      }
    }).finally(() => this.calls.delete(call));
  }

  async open<T>(url: string, signal: AbortSignal | undefined, work: (tabId: number, tab: string, landed: Landed) => Promise<T>): Promise<T> {
    signal?.throwIfAborted();
    const { tab } = await this.tabs.open({ owner: OWNER });
    let handedOver: number | undefined;
    try {
      const tabId = Number(await this.refOf(tab));
      return await this.hold(tabId, async () => {
        signal?.throwIfAborted();
        const landed = await this.tabs.navigate({ owner: OWNER, tab, url });
        signal?.throwIfAborted();
        handedOver = tabId;
        return work(tabId, tab, landed);
      });
    } catch (error) {
      if (handedOver !== undefined) {
        if (this.numbers.get(tab) !== handedOver) throw error;
        throw new Error(`${(error as Error).message.replaceAll(tab, String(handedOver))} The page is open as ref_id ${handedOver}.`, { cause: error });
      }
      const closed = await this.tabs.close({ owner: OWNER, tab }).then(() => true, () => false);
      const message = withAdvice((error as Error).message, url);
      throw new Error(closed ? message : `${message} The new tab may still be open.`, { cause: error });
    }
  }

  async release(tabId: number): Promise<void> {
    for (const call of this.calls) if (call.tabId === tabId) call.stopped = true;
    await this.letGo(tabId);
  }

  private async letGo(tabId: number): Promise<void> {
    const claimed = this.claimed.get(tabId);
    if (!claimed) return;
    this.drop(tabId, claimed);
    const reset = this.isOpen(claimed) ? await this.tabs.release({ owner: OWNER, tab: claimed.tab }).then(() => true, () => false) : true;
    await this.bridge.release(tabId);
    if (!reset) throw new Error(`Tab ${tabId} is handed back, but it did not confirm that its phone settings are off. Reload it if it still looks like a phone or stays slow.`);
  }

  async close(): Promise<void> {
    this.ended();
    await this.bridge.close();
  }

  private ended(): void {
    for (const [tabId, claimed] of this.claimed) this.drop(tabId, claimed);
    this.tabs.forget();
    rmSync(this.dir, { recursive: true, force: true });
  }

  private async claim(tabId: number): Promise<Claimed> {
    const known = this.claimed.get(tabId);
    if (known && this.isOpen(known)) return known;
    if (known) this.drop(tabId, known);
    const targetId = await this.bridge.claim(tabId).catch(async (error: Error) => { throw await this.unclaimable(tabId, error); });
    try {
      const { tab } = await this.tabs.claim({ owner: OWNER, page: await this.pageOf(targetId) });
      return this.keep(tabId, tab);
    } catch (error) {
      await this.bridge.release(tabId).catch(() => {});
      throw error;
    }
  }

  private async unclaimable(tabId: number, error: Error): Promise<Error> {
    if (error.message.includes("already claimed")) {
      return new Error(`Another agent is using tab ${tabId}. It is free once that agent lets go of it, or after 20 minutes without use. To work now, open your own tab with open and a url.`, { cause: error });
    }
    if (!/No tab with/.test(error.message)) return error;
    const tabs = await Promise.race([this.list().catch(() => undefined), pause(LIST_MS, undefined, { ref: false })]);
    if (!tabs) return new Error(`Tab ${tabId} is not open. Call tabs to see open tabs.`, { cause: error });
    const named = tabs.slice(0, TABS_NAMED).map(({ tabId: id, title }) => `${id} "${cut(title.replace(/["\\\s]+/g, " "), TITLE_CHARS)}"`);
    const more = tabs.length > named.length ? `\n${tabs.length - named.length} more: call tabs, with query to search.` : "";
    return new Error(`Tab ${tabId} is not open. ${named.length ? `Open tabs:\n${named.join("\n")}${more}` : "No web page is open in the user's Chrome."}`, { cause: error });
  }

  private keep(tabId: number, tab: string): Claimed {
    const claimed = { tab };
    this.claimed.set(tabId, claimed);
    this.numbers.set(tab, tabId);
    return claimed;
  }

  private drop(tabId: number, claimed: Claimed): void {
    clearTimeout(claimed.timer);
    this.claimed.delete(tabId);
    this.numbers.delete(claimed.tab);
    this.actions.forget(String(tabId));
  }

  private isOpen({ tab }: Claimed): boolean {
    try {
      return !this.tabs.page({ owner: OWNER, tab }).isClosed();
    } catch {
      return false;
    }
  }

  private async refOf(tab: string): Promise<string> {
    const known = this.numbers.get(tab);
    if (known !== undefined) return String(known);
    const targetId = await this.targetOf(this.tabs.page({ owner: OWNER, tab }));
    const tabId = this.bridge.tabIdOf(targetId);
    if (tabId === undefined) throw new Error("The tab was closed.");
    this.rest(tabId, this.keep(tabId, tab));
    return String(tabId);
  }

  private targetOf(page: Page): Promise<string> {
    const known = this.targets.get(page);
    if (known) return known;
    const found = this.context.newCDPSession(page).then(async (session) => {
      const { targetInfo } = await session.send("Target.getTargetInfo");
      await session.detach();
      return targetInfo.targetId;
    });
    this.targets.set(page, found);
    return found;
  }

  private async pageOf(targetId: string): Promise<Page> {
    const deadline = Date.now() + APPEAR_MS;
    while (Date.now() < deadline) {
      for (const page of this.context.pages()) if (await this.targetOf(page).catch(() => "") === targetId) return page;
      await new Promise((resolve) => setTimeout(resolve, APPEAR_POLL_MS));
    }
    throw new Error("Chrome did not hand over the tab in time. Try again.");
  }

  private rest(tabId: number, claimed: Claimed): void {
    clearTimeout(claimed.timer);
    if (this.claimed.get(tabId) !== claimed) return;
    claimed.timer = setTimeout(() => void this.letGo(tabId).catch((error: Error) => console.error(`[browser] ${error.message}`)), this.idleMs);
    claimed.timer.unref();
  }
}
