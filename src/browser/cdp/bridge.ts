import { randomBytes } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { WebSocketServer, type WebSocket } from "ws";
import { attachFrames, connectBroker, encode, type Broker, type HostMessage } from "./extension.js";

type Params = Record<string, unknown>;
type Command = { id: number; method: string; params?: Params; sessionId?: string };
type TargetInfo = { targetId: string } & Params;
type Reply = (error: Error | undefined, result: Params) => void;
type Tab = { tabId: number; sessionId: string; info: TargetInfo; aliases: Set<string> };

const BROWSER_SESSION = "browser";
const IGNORED = new Set(["Target.setAutoAttach", "Target.setDiscoverTargets", "Browser.setDownloadBehavior"]);

/** Serves the tabs one agent claims in the user's Chrome as a browser that Playwright can connect to. */
export class Bridge {
  private nextId = 0;
  private readonly waiting = new Map<number, Reply>();
  private readonly tabs = new Map<number, Tab>();
  private readonly sessions = new Map<string, Tab>();
  private readonly attaching = new Map<number, Promise<Tab>>();
  private engine?: WebSocket;

  private constructor(private readonly broker: Broker, private readonly server: WebSocketServer, readonly url: string) {
    attachFrames(broker.socket, (message) => this.fromChrome(message), () => void this.close());
    server.on("connection", (socket) => {
      if (this.engine) return socket.close();
      this.engine = socket;
      socket.on("message", (data) => void this.fromEngine(JSON.parse(String(data)) as Command));
      socket.once("close", () => void this.close());
    });
  }

  static async start(timeoutMs?: number, signal?: AbortSignal): Promise<Bridge> {
    const broker = await connectBroker(timeoutMs, signal);
    const path = `/${randomBytes(32).toString("hex")}`;
    const server = new WebSocketServer({ host: "127.0.0.1", port: 0, path });
    await once(server, "listening");
    return new Bridge(broker, server, `ws://127.0.0.1:${(server.address() as AddressInfo).port}${path}`);
  }

  async claim(tabId: number): Promise<string> {
    return (await this.attach(tabId)).info.targetId;
  }

  async list(): Promise<Array<{ tabId: number; title: string; url: string }>> {
    const { tabs } = await this.ask({ kind: "control", op: "listTabs" });
    return tabs as Array<{ tabId: number; title: string; url: string }>;
  }

  async close(): Promise<void> {
    this.engine?.terminate();
    this.server.close();
    for (const reply of this.waiting.values()) reply(new Error("The connection to Chrome closed."), {});
    this.waiting.clear();
    await this.broker.close();
  }

  private send(message: HostMessage, reply: Reply): void {
    const id = ++this.nextId;
    const frame = encode({ ...message, id, controllerId: this.broker.controllerId });
    this.waiting.set(id, reply);
    this.broker.socket.write(frame);
  }

  private ask(message: HostMessage): Promise<Params> {
    return new Promise((resolve, reject) => this.send(message, (error, result) => error ? reject(error) : resolve(result)));
  }

  private attach(tabId: number, opener?: Tab): Promise<Tab> {
    const known = this.tabs.get(tabId);
    if (known) return Promise.resolve(known);
    let attaching = this.attaching.get(tabId);
    if (!attaching) {
      attaching = this.introduce(tabId, opener).finally(() => this.attaching.delete(tabId));
      this.attaching.set(tabId, attaching);
    }
    return attaching;
  }

  private async introduce(tabId: number, opener?: Tab): Promise<Tab> {
    const { sessionId } = await this.ask({ kind: "control", op: "attach", tabId, frames: true }) as { sessionId: string };
    const command = (method: string, params: Params = {}) => this.ask({ kind: "cdp", sessionId, method, params });
    const { targetInfo } = await command("Target.getTargetInfo") as { targetInfo: TargetInfo };
    // Without it a page in a background tab draws no frames, and a click waits for one.
    await command("Emulation.setFocusEmulationEnabled", { enabled: true });
    const info = { ...targetInfo, attached: true, ...(opener ? { openerId: opener.info.targetId } : {}) };
    const tab = { tabId, sessionId, info, aliases: new Set<string>() };
    this.tabs.set(tabId, tab);
    this.sessions.set(sessionId, tab);
    this.tell({ method: "Target.attachedToTarget", params: { sessionId, waitingForDebugger: false, targetInfo: info } });
    return tab;
  }

  private tell(message: Params): void {
    this.engine?.send(JSON.stringify(message));
  }

  private fromChrome(message: HostMessage): void {
    if (message.id != null) {
      const reply = this.waiting.get(message.id);
      this.waiting.delete(message.id);
      reply?.(message.ok === false ? new Error(message.error?.message ?? "Chrome refused the command.") : undefined, message.result ?? {});
      return;
    }
    if (message.kind === "opened") {
      const opener = this.tabs.get(message.openerTabId!);
      if (opener) this.attach(message.tabId!, opener).catch(() => {});
      return;
    }
    if (message.kind === "detached") {
      const tab = this.tabs.get(message.tabId!);
      if (!tab) return;
      this.tabs.delete(tab.tabId);
      for (const sessionId of [tab.sessionId, ...tab.aliases]) {
        this.sessions.delete(sessionId);
        this.tell({ method: "Target.detachedFromTarget", params: { sessionId, targetId: tab.info.targetId } });
      }
      return;
    }
    if (message.kind !== "event") return;
    const { method, params, sessionId } = message;
    this.tell({ method, params, sessionId });
    for (const alias of this.sessions.get(sessionId!)?.aliases ?? []) this.tell({ method, params, sessionId: alias });
  }

  private async fromEngine({ id, method, params = {}, sessionId }: Command): Promise<void> {
    const refuse = (error: unknown) => this.tell({ id, sessionId, error: { code: -32000, message: error instanceof Error ? error.message : String(error) } });
    try {
      if (sessionId && sessionId !== BROWSER_SESSION) {
        // Passed on in the same tick, because an event that overtakes the reply before it is lost to Playwright.
        this.send({ kind: "cdp", sessionId: this.sessions.get(sessionId)?.sessionId ?? sessionId, method, params }, (error, result) => error ? refuse(error) : this.tell({ id, sessionId, result }));
      } else this.tell({ id, sessionId, result: await this.browserCommand(method, params) });
    } catch (error) {
      refuse(error);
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
        return { protocolVersion: "1.3", product: "Chrome/agent-hands", revision: "", userAgent: "", jsVersion: "" };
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
        const alias = String(params.sessionId);
        this.sessions.get(alias)?.aliases.delete(alias);
        return {};
      }
      case "Target.createTarget": {
        const { targetId } = await this.ask({ kind: "control", op: "createTarget", url: String(params.url ?? "about:blank"), background: true });
        return { targetId: await this.claim(Number(targetId)) };
      }
      case "Target.closeTarget":
        await this.ask({ kind: "control", op: "closeTab", tabId: target().tabId });
        return { success: true };
    }
    if (IGNORED.has(method)) return {};
    throw new Error(`${method} is not available for the whole browser in the user's Chrome.`);
  }
}
