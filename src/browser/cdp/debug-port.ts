import { WebSocket } from "ws";
import type { Channel, HostMessage } from "./extension.js";

type Params = Record<string, unknown>;
type Target = { targetId: string; type: string; title: string; url: string; openerId?: string };
type Answer = { id?: number; method?: string; params?: Params; result?: Params; error?: { message: string }; sessionId?: string };

type Saving = { tabId?: number; url?: string; name?: string; state: string; file?: string; bytes?: number };

const TAB_KNOWN_MS = 5_000;
const MOST_BYTES = 256 << 20;

// 48 bits of the target id: the same tab keeps its number across connections, and it fits a JavaScript number.
const numberOf = (targetId: string) => Number.parseInt(targetId.slice(0, 12), 16);

/** Speaks the extension's messages to a Chrome started with a remote-debugging port. */
export async function connectDebugPort(url: string, signal?: AbortSignal): Promise<Channel> {
  const socket = new WebSocket(url, { maxPayload: MOST_BYTES });
  const abort = () => socket.terminate();
  if (signal?.aborted) abort();
  signal?.addEventListener("abort", abort, { once: true });
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once("open", resolve);
      socket.once("error", reject);
      socket.once("close", () => reject(new Error("Chrome closed the remote-debugging connection.")));
    });
  } finally {
    signal?.removeEventListener("abort", abort);
  }

  let nextId = 0;
  let tell: (message: HostMessage) => void = () => {};
  const waiting = new Map<number, (answer: Answer) => void>();
  const targets = new Map<number, string>();
  const attached = new Map<string, number>();
  const openers = new Map<string, number>();
  const downloads = new Map<string, Saving>();
  const send = (method: string, params: Params = {}, sessionId?: string) => new Promise<Params>((resolve, reject) => {
    const id = ++nextId;
    waiting.set(id, ({ error, result }) => error ? reject(new Error(error.message)) : resolve(result ?? {}));
    socket.send(JSON.stringify({ id, method, params, sessionId }));
  });
  const pages = async () => {
    const { targetInfos } = await send("Target.getTargets") as { targetInfos: Target[] };
    const open = targetInfos.filter(({ type, url: at }) => type === "page" && !at.startsWith("chrome://"));
    for (const { targetId } of open) targets.set(numberOf(targetId), targetId);
    return open;
  };
  const targetOf = async (tabId: number) => {
    if (!targets.has(tabId)) await pages();
    const targetId = targets.get(tabId);
    if (!targetId) throw new Error(`No tab with id: ${tabId}.`);
    return targetId;
  };
  const control = async ({ op, tabId, sessionId, url: at }: HostMessage): Promise<Params> => {
    switch (op) {
      case "version":
        await send("Target.setDiscoverTargets", { discover: true });
        await send("Browser.setDownloadBehavior", { behavior: "default", eventsEnabled: true });
        return { userAgent: (await send("Browser.getVersion")).userAgent };
      case "listTabs":
        return { tabs: (await pages()).map(({ targetId, title, url: address }) => ({ tabId: numberOf(targetId), title, url: address })) };
      case "attach": {
        const targetId = await targetOf(tabId!);
        const answer = await send("Target.attachToTarget", { targetId, flatten: true }).catch((error: Error) => {
          throw /No target with given id/.test(error.message) ? new Error(`No tab with id: ${tabId}.`) : error;
        });
        const session = String(answer.sessionId);
        attached.set(session, tabId!);
        return { sessionId: session };
      }
      case "detach":
        attached.delete(sessionId!);
        return send("Target.detachFromTarget", { sessionId });
      case "createTarget": {
        const targetId = String((await send("Target.createTarget", { url: at, background: true })).targetId);
        targets.set(numberOf(targetId), targetId);
        return { targetId: String(numberOf(targetId)) };
      }
      case "closeTab":
        return send("Target.closeTarget", { targetId: await targetOf(tabId!) });
      default:
        throw new Error("Unsupported host message.");
    }
  };
  const saving = (guid: string, news: Partial<Saving>) => {
    const { tabId, ...download } = { state: "running", ...downloads.get(guid), ...news };
    downloads.set(guid, { tabId, ...download });
    if (download.state !== "running") setTimeout(() => downloads.delete(guid), TAB_KNOWN_MS).unref();
    if (tabId === undefined || download.name === undefined) return;
    tell({ kind: "download", tabId, params: { id: guid, ...download } });
  };
  const event = ({ method, params = {}, sessionId }: Answer) => {
    if (method === "Page.downloadWillBegin" && attached.has(sessionId!)) saving(String(params.guid), { tabId: attached.get(sessionId!) });
    if (sessionId) return tell({ kind: "event", method, params, sessionId });
    if (method === "Target.targetCreated") {
      const { targetId, type, openerId } = params.targetInfo as Target;
      const openerTabId = openerId ? numberOf(openerId) : undefined;
      if (type !== "page" || openerTabId === undefined || ![...attached.values()].includes(openerTabId)) return;
      targets.set(numberOf(targetId), targetId);
      openers.set(targetId, openerTabId);
      tell({ kind: "opened", tabId: numberOf(targetId), openerTabId });
    } else if (method === "Target.targetDestroyed") {
      targets.delete(numberOf(String(params.targetId)));
      openers.delete(String(params.targetId));
    } else if (method === "Browser.downloadWillBegin") {
      const tabId = openers.get(String(params.frameId));
      saving(String(params.guid), { url: String(params.url), name: String(params.suggestedFilename), ...(tabId === undefined ? {} : { tabId }) });
    } else if (method === "Browser.downloadProgress" && params.state !== "inProgress") {
      const done = params.state === "completed";
      saving(String(params.guid), done ? { state: "done", file: String(params.filePath), bytes: Number(params.receivedBytes) } : { state: "failed" });
    } else if (method === "Target.detachedFromTarget") {
      const tabId = attached.get(String(params.sessionId));
      if (attached.delete(String(params.sessionId))) tell({ kind: "detached", tabId, sessionId: String(params.sessionId) });
    }
  };

  return {
    send(message) {
      const { id, kind, method, params, sessionId } = message;
      (kind === "cdp" ? send(method!, params, sessionId) : control(message)).then(
        (result) => tell({ id, ok: true, result }),
        (error: Error) => tell({ id, ok: false, error: { message: error.message } }),
      );
    },
    listen(onMessage, onClose) {
      tell = onMessage;
      socket.on("message", (data) => {
        const answer = JSON.parse(String(data)) as Answer;
        if (answer.id === undefined) return event(answer);
        waiting.get(answer.id)?.(answer);
        waiting.delete(answer.id);
      });
      socket.once("close", onClose);
      if (socket.readyState !== WebSocket.OPEN) onClose();
    },
    async close() {
      socket.close();
    },
  };
}
