import { randomBytes } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { setTimeout as pause } from "node:timers/promises";
import type { Download } from "@zmerchant/browser-tabs";
import { WebSocketServer, type WebSocket } from "ws";
import { connectExtension, type Channel, type HostMessage } from "./extension.js";
import { FrontApp } from "./front-app.js";

type Params = Record<string, unknown>;
type Command = { id: number; method: string; params?: Params; sessionId?: string };
type TargetInfo = { targetId: string } & Params;
type Reply = { resolve(result: Params): void; reject(error: Error): void };
type Tab = { tabId: number; sessionId: string; info: TargetInfo; aliases: Set<string> };

const BROWSER_SESSION = "browser";
const CLOSE_MS = 500;
const CLOSED = "The connection to Chrome closed.";
const UNSUPPORTED = "Unsupported host message.";
const IGNORED = new Set(["Target.setDiscoverTargets", "Browser.setDownloadBehavior"]);

/** Serves the tabs one agent claims in the user's Chrome as a browser that Playwright can connect to. */
export class Bridge {
  private nextId = 0;
  private readonly waiting = new Map<number, Reply>();
  private readonly tabs = new Map<number, Tab>();
  private readonly sessions = new Map<string, Tab>();
  private readonly attaching = new Map<number, Promise<Tab>>();
  private engine?: WebSocket;
  private introducing = false;
  private closed = false;
  private userAgent = "";
  onDownload?: (tabId: number, download: Download) => void;

  private constructor(private readonly channel: Channel, private readonly server: WebSocketServer, readonly url: string, private readonly frontApp: FrontApp) {
    // One message per turn, so that whatever a reply sets off is passed on before the event behind it.
    channel.listen((message) => void setImmediate(() => this.fromChrome(message)), () => void this.close());
    server.on("connection", (socket) => {
      if (this.engine) return socket.close();
      this.engine = socket;
      socket.on("message", (data) => void this.fromEngine(JSON.parse(String(data)) as Command));
      socket.once("close", () => void this.close());
    });
  }

  static async start(timeoutMs?: number, signal?: AbortSignal): Promise<Bridge> {
    return Bridge.over(await connectExtension(timeoutMs, signal));
  }

  static async over(channel: Channel, frontApp = new FrontApp()): Promise<Bridge> {
    const path = `/${randomBytes(32).toString("hex")}`;
    const server = new WebSocketServer({ host: "127.0.0.1", port: 0, path });
    await once(server, "listening");
    const bridge = new Bridge(channel, server, `ws://127.0.0.1:${(server.address() as AddressInfo).port}${path}`, frontApp);
    try {
      bridge.userAgent = String((await bridge.ask({ kind: "control", op: "version" })).userAgent);
      return bridge;
    } catch (error) {
      await bridge.close();
      if ((error as Error).message !== UNSUPPORTED) throw error;
      throw new Error("The agent-hands extension running in Chrome is older than this version. Reload it at chrome://extensions.");
    }
  }

  async claim(tabId: number): Promise<string> {
    return (await this.attach(tabId)).info.targetId;
  }

  tabIdOf(targetId: string): number | undefined {
    return [...this.tabs.values()].find(({ info }) => info.targetId === targetId)?.tabId;
  }

  async release(tabId: number): Promise<void> {
    const tab = this.tabs.get(tabId);
    if (!tab) return;
    this.forget(tab);
    await this.ask({ kind: "control", op: "detach", sessionId: tab.sessionId });
  }

  async notify(tabId: number, need?: string): Promise<void> {
    await this.ask({ kind: "control", op: "notify", tabId, ...(need === undefined ? {} : { need }) });
  }

  async list(): Promise<Array<{ tabId: number; title: string; url: string }>> {
    const { tabs } = await this.ask({ kind: "control", op: "listTabs" });
    return tabs as Array<{ tabId: number; title: string; url: string }>;
  }

  async close(): Promise<void> {
    this.closed = true;
    this.frontApp.stop();
    this.engine?.terminate();
    this.server.close();
    for (const { reject } of this.waiting.values()) reject(new Error(CLOSED));
    this.waiting.clear();
    await this.channel.close();
  }

  private ask(message: HostMessage): Promise<Params> {
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      if (this.closed) throw new Error(CLOSED);
      this.waiting.set(id, { resolve, reject });
      try {
        this.channel.send({ ...message, id });
      } catch (error) {
        this.waiting.delete(id);
        throw error;
      }
    });
  }

  private attach(tabId: number, { opener, created = false }: { opener?: Promise<Tab>; created?: boolean } = {}): Promise<Tab> {
    const known = this.tabs.get(tabId);
    if (known) return Promise.resolve(known);
    let attaching = this.attaching.get(tabId);
    if (!attaching) {
      attaching = this.introduce(tabId, opener, created).finally(() => this.attaching.delete(tabId));
      this.attaching.set(tabId, attaching);
    }
    return attaching;
  }

  private async introduce(tabId: number, opener: Promise<Tab> | undefined, created: boolean): Promise<Tab> {
    let sessionId: string | undefined;
    try {
      sessionId = String((await this.ask({ kind: "control", op: "attach", tabId, frames: true })).sessionId);
      const { targetInfo } = await this.ask({ kind: "cdp", sessionId, method: "Target.getTargetInfo" }) as { targetInfo: TargetInfo };
      await this.ask({ kind: "cdp", sessionId, method: "Emulation.setFocusEmulationEnabled", params: { enabled: true } });
      const from = await opener?.catch(() => undefined);
      const info = { ...targetInfo, attached: true, ...(from ? { openerId: from.info.targetId } : {}) };
      const tab = { tabId, sessionId, info, aliases: new Set<string>() };
      this.tabs.set(tabId, tab);
      this.sessions.set(sessionId, tab);
      if (this.introducing) this.present(tab);
      return tab;
    } catch (error) {
      if (created) await this.ask({ kind: "control", op: "closeTab", tabId }).catch(() => {});
      else if (sessionId) await this.ask({ kind: "control", op: "detach", sessionId }).catch(() => {});
      throw error;
    }
  }

  private present({ sessionId, info }: Tab): void {
    this.tell({ method: "Target.attachedToTarget", params: { sessionId, waitingForDebugger: false, targetInfo: info } });
  }

  private forget(tab: Tab): void {
    this.tabs.delete(tab.tabId);
    for (const sessionId of [tab.sessionId, ...tab.aliases]) {
      this.sessions.delete(sessionId);
      this.tell({ method: "Target.detachedFromTarget", params: { sessionId, targetId: tab.info.targetId } });
    }
  }

  private tell(message: Params): void {
    this.engine?.send(JSON.stringify(message));
  }

  private fromChrome(message: HostMessage): void {
    if (message.id != null) {
      const reply = this.waiting.get(message.id);
      this.waiting.delete(message.id);
      if (message.ok === false) reply?.reject(new Error(message.error?.message ?? "Chrome refused the command."));
      else reply?.resolve(message.result ?? {});
      return;
    }
    if (message.kind === "opened") {
      void this.frontApp.restore();
      const known = this.tabs.get(message.openerTabId!);
      const opener = known ? Promise.resolve(known) : this.attaching.get(message.openerTabId!);
      this.attach(message.tabId!, { opener }).catch(() => {});
      return;
    }
    if (message.kind === "download") {
      this.onDownload?.(message.tabId!, message.params as Download);
      return;
    }
    if (message.kind === "detached") {
      const tab = this.tabs.get(message.tabId!);
      if (tab) this.forget(tab);
      return;
    }
    if (message.kind !== "event") return;
    const { method, params, sessionId } = message;
    this.tell({ method, params, sessionId });
    for (const alias of this.sessions.get(sessionId!)?.aliases ?? []) this.tell({ method, params, sessionId: alias });
  }

  private async fromEngine({ id, method, params = {}, sessionId }: Command): Promise<void> {
    this.frontApp.watch();
    try {
      const own = !sessionId || sessionId === BROWSER_SESSION;
      const result = method === "Page.bringToFront" ? {} : own ? await this.browserCommand(method, params) : await this.ask({ kind: "cdp", sessionId: this.sessions.get(sessionId)?.sessionId ?? sessionId, method, params });
      this.tell({ id, sessionId, result });
    } catch (error) {
      this.tell({ id, sessionId, error: { code: -32000, message: error instanceof Error ? error.message : String(error) } });
    }
  }

  private async browserCommand(method: string, params: Params): Promise<Params> {
    const target = () => {
      const tab = [...this.tabs.values()].find(({ info }) => info.targetId === params.targetId);
      if (!tab) throw new Error(`No claimed tab has the target ${String(params.targetId)}.`);
      return tab;
    };
    switch (method) {
      case "Browser.getVersion":
        return { protocolVersion: "1.3", product: /Chrome\/[\d.]+/.exec(this.userAgent)?.[0] ?? "Chrome/0", revision: "", userAgent: this.userAgent, jsVersion: "" };
      case "Target.setAutoAttach":
        if (!this.introducing) {
          this.introducing = true;
          for (const tab of this.tabs.values()) this.present(tab);
        }
        return {};
      case "Target.getTargetInfo":
        return { targetInfo: { targetId: "browser", type: "browser", title: "", url: "", attached: true, canAccessOpener: false } };
      case "Target.attachToBrowserTarget":
        return { sessionId: BROWSER_SESSION };
      case "Target.attachToTarget": {
        const tab = target();
        const alias = randomBytes(16).toString("hex");
        tab.aliases.add(alias);
        this.sessions.set(alias, tab);
        return { sessionId: alias };
      }
      case "Target.detachFromTarget": {
        const session = String(params.sessionId);
        const tab = this.sessions.get(session);
        if (!tab) throw new Error("Unknown or detached browser session.");
        if (tab.aliases.delete(session)) this.sessions.delete(session);
        else {
          await this.ask({ kind: "control", op: "detach", sessionId: session });
          this.forget(tab);
        }
        return {};
      }
      case "Target.createTarget": {
        const { targetId } = await this.ask({ kind: "control", op: "createTarget", url: String(params.url ?? "about:blank"), background: true, ...(process.env.AGENT_HANDS_TAB_GROUP === "0" ? { group: false } : {}) });
        return { targetId: (await this.attach(Number(targetId), { created: true })).info.targetId };
      }
      case "Storage.getCookies":
      case "Storage.setCookies": {
        const tab = this.tabs.values().next().value;
        if (!tab) throw new Error("Claim a tab before using the browser's cookies.");
        const { browserContextId, ...rest } = params;
        return this.ask({ kind: "cdp", sessionId: tab.sessionId, method, params: rest });
      }
      case "Storage.clearCookies":
        throw new Error("Clearing every cookie would sign the user out of all their sites. Delete single cookies with Network.deleteCookies, or use a private browser.");
      case "Target.closeTarget": {
        const { tabId } = target();
        const close = () => this.ask({ kind: "control", op: "closeTab", tabId });
        const first = close();
        // Chrome lets a page object to closing, and a stuck page never answers. Asked again, it closes the tab.
        if (await Promise.race([first.then(() => true), pause(CLOSE_MS, false, { ref: false })])) return { success: true };
        const again = close().catch(async (error: unknown) => {
          await pause(CLOSE_MS, undefined, { ref: false });
          throw error;
        });
        await Promise.race([first, again]);
        return { success: true };
      }
    }
    if (IGNORED.has(method)) return {};
    throw new Error(`${method} is not available for the whole browser in the user's Chrome.`);
  }
}
