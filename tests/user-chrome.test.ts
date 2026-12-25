import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { chromium } from "playwright-core";
import { Bridge } from "../src/browser/cdp/bridge.js";
import { UserChrome } from "../src/browser/user-chrome.js";
import { startExtensionChrome } from "./extension-chrome.js";

const PAGE = `<title>Shop</title><h1>Shop</h1><input aria-label="Name"><button onclick="out.textContent = 'hi ' + document.querySelector('input').value">Greet</button><button onclick="window.open('/pop')">Pop</button><a href="/pop" target="_blank">Link</a><p id="out"></p>`;

describe("the user's Chrome on the engine", { timeout: 30_000 }, () => {
  let server: Server;
  let base: string;
  let browser: Awaited<ReturnType<typeof startExtensionChrome>>;
  let chrome: UserChrome;

  beforeAll(async () => {
    server = createServer((request, response) => response.setHeader("content-type", "text/html").end(request.url === "/pop" ? "<title>Pop</title><h1>Popped</h1>" : PAGE));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    browser = await startExtensionChrome(`${base}/mine`);
    for (const [key, value] of Object.entries(browser.env)) vi.stubEnv(key, value);
    chrome = await UserChrome.connect(await Bridge.start(20_000));
  }, 40_000);
  afterAll(async () => {
    await chrome?.close();
    await browser?.stop();
    server?.close();
    vi.unstubAllEnvs();
  });

  const mine = async () => (await vi.waitFor(async () => {
    const tab = (await chrome.list()).find(({ url }) => url === `${base}/mine`);
    expect(tab).toBeDefined();
    return tab!;
  }, 5000)).tabId;
  const refIn = (page: unknown, name: string) => new RegExp(`"${name}" \\[ref=(\\w+)\\]`).exec(String(page))![1];

  it("works in the user's own tab under its tab number", async () => {
    const tabId = await mine();
    const page = await chrome.run(tabId, "open", {});
    expect(page).toContain(`ref_id: ${tabId}`);
    await chrome.run(tabId, "type", { ref: refIn(page, "Name"), text: "Ann" });
    expect(await chrome.run(tabId, "click", { ref: refIn(page, "Greet") })).toMatchObject({ ref_id: String(tabId), title: "Shop" });
    expect(await chrome.run(tabId, "text", { selector: "#out" })).toMatchObject({ text: "hi Ann" });
  });

  it("names a tab the page opens by its number, and works in it", async () => {
    const tabId = await mine();
    const { opened } = await chrome.run(tabId, "click", { selector: "text=Pop" }) as { opened: Array<{ ref_id: string }> };
    const popup = Number(opened[0].ref_id);
    expect((await chrome.list()).map((tab) => tab.tabId)).toContain(popup);
    expect(await chrome.run(popup, "text", {})).toMatchObject({ text: "Popped" });
    await chrome.run(popup, "close", {});
    expect((await chrome.list()).map((tab) => tab.tabId)).not.toContain(popup);
  });

  it("lets go of a tab it claimed but could not use", async () => {
    const tabId = await mine();
    await chrome.release(tabId);
    const broken = vi.spyOn(chrome as unknown as { pageOf(): Promise<never> }, "pageOf").mockRejectedValueOnce(new Error("not in time"));
    await expect(chrome.run(tabId, "open", {})).rejects.toThrow("not in time");
    broken.mockRestore();
    const other = await UserChrome.connect(await Bridge.start(20_000));
    expect(await other.run(tabId, "text", { selector: "h1" })).toMatchObject({ text: "Shop" });
    await other.close();
  });

  it("says when another agent has the tab", async () => {
    const tabId = await mine();
    await chrome.run(tabId, "open", {});
    const other = await UserChrome.connect(await Bridge.start(20_000));
    await expect(other.run(tabId, "open", {})).rejects.toThrow(`Another agent is using tab ${tabId}`);
    await other.close();
  });

  it("lets a tab go and takes it back", async () => {
    const tabId = await mine();
    await chrome.run(tabId, "open", {});
    await chrome.release(tabId);
    expect(chrome.claims).toBe(0);
    expect(await chrome.run(tabId, "evaluate", { expression: "document.title" })).toMatchObject({ value: "Shop" });
  });

  it("opens a page in a new tab, and leaves none when the page cannot be reached", async () => {
    const opened = await chrome.open(`${base}/new`, undefined, async (tabId, tab, landed) => ({ tabId, landed: await chrome.actions.landed(landed, "Opened") }));
    expect(opened.landed).toMatchObject({ ref_id: String(opened.tabId), url: `${base}/new` });
    await chrome.run(opened.tabId, "close", {});
    const before = (await chrome.list()).length;
    await expect(chrome.open("http://127.0.0.1:1/", undefined, async () => {})).rejects.toThrow("ERR_");
    expect(await chrome.list()).toHaveLength(before);
  });

  it("keeps agents' tabs in one folded group, also when their pages open more", async () => {
    const debug = await chromium.connectOverCDP(browser.debugUrl);
    try {
      const worker = await vi.waitFor(async () => {
        const found = debug.contexts()[0].serviceWorkers().find((each) => each.url().startsWith("chrome-extension://mbikofionjpmibfbijbpgninjpepblae/"))!;
        expect(await found.evaluate("!!chrome.tabGroups")).toBe(true);
        return found;
      }, 10_000);
      const seen = () => worker.evaluate(`(async () => {
        const [groups, tabs] = await Promise.all([chrome.tabGroups.query({}), chrome.tabs.query({})]);
        return { groups: groups.map(({ title, collapsed }) => ({ title, collapsed })), grouped: tabs.filter(({ groupId }) => groupId !== -1).length, front: tabs.find(({ active }) => active).url };
      })()`);
      const open = () => chrome.open(`${base}/new`, undefined, async (tabId) => tabId);
      const ids = await Promise.all([open(), open()]);
      const folded = { groups: [{ title: "agents", collapsed: true }], front: `${base}/mine` };
      expect(await seen()).toEqual({ ...folded, grouped: 2 });
      for (const selector of ["text=Pop", "text=Link"]) {
        const { opened } = await chrome.run(ids[0], "click", { selector }) as { opened: Array<{ ref_id: string }> };
        ids.push(Number(opened[0].ref_id));
        await vi.waitFor(async () => expect(await seen()).toEqual({ ...folded, grouped: ids.length }), 5000);
      }
      for (const id of ids) await chrome.run(id, "close", {});
      expect(await seen()).toEqual({ groups: [], grouped: 0, front: `${base}/mine` });
    } finally {
      await debug.close();
    }
  });

  it("says where to open a page Chrome does not let an extension reach", async () => {
    await expect(chrome.open("data:text/html,<p>Ready</p>", undefined, async () => {})).rejects.toThrow('use a private browser for this one, with browser "qa"');
  });

  it("says a tab is gone once the user has closed it", async () => {
    await expect(chrome.run(999_999, "open", {})).rejects.toThrow("Tab 999999 is not open");
  });
});
