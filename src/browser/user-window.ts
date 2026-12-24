import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Chrome, Output, Tabs } from "@zmerchant/browser-tabs";
import { PageActions, type Fields } from "./page-actions.js";

const OWNER = "window";
const CHECK_LIMIT_MS = 500;

type Page = ReturnType<Tabs["page"]>;
type Opened = { chrome: Chrome; tabs: Tabs; tab: string; page: Page; dir: string };
export interface WindowOptions { executablePath?: string; headless?: boolean }

async function moveLogin(from: Page, to: Page): Promise<void> {
  const url = from.url();
  await to.context().setStorageState(await from.context().storageState({ indexedDB: true }));
  const kept = await from.evaluate(() => ({ ...sessionStorage })).catch(() => ({}));
  await to.goto(url, { waitUntil: "domcontentloaded" });
  if (Object.keys(kept).length === 0) return;
  await to.evaluate((entries) => { for (const [key, value] of Object.entries(entries)) sessionStorage.setItem(key, value as string); }, kept);
  await to.reload({ waitUntil: "domcontentloaded" });
}

const answerPage = (text: string) => `<!doctype html><meta charset="utf-8"><title>agent-hands</title><p style="font: 16px system-ui; margin: 3em">${text}</p>`;

/** Offers a private browser's page in a window, which opens only when the user follows the link. */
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
      await moveLogin(this.page, page);
      if (this.closed) throw new Error("The wait ended.");
      return this.opened = { chrome, tabs, tab, page, dir };
    } catch (error) {
      await chrome.close();
      rmSync(dir, { recursive: true, force: true });
      throw error;
    }
  }

  /** Once the condition holds in the window, takes its login and address back to the private browser. */
  async finished(condition: Fields): Promise<boolean> {
    const { opened } = this;
    if (!opened) return false;
    if (opened.page.isClosed()) {
      await this.shut();
      return false;
    }
    const actions = new PageActions(opened.tabs, OWNER, (tab) => tab);
    if (!await actions.perform(opened.tab, "wait", { ...condition, timeout_ms: CHECK_LIMIT_MS }).then(() => true, () => false)) return false;
    await moveLogin(opened.page, this.page);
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
