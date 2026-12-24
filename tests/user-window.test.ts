import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { HeadlessBrowsers } from "../src/browser/headless.js";
import { Runs } from "../src/browser/runs.js";
import { offerWindow } from "../src/browser/tell-user.js";
import { parseWorkflow } from "../src/browser/workflow-file.js";

const LOGIN = `<title>Bank</title><button onclick="document.cookie = 'who=zed'; localStorage.theme = 'dark'; sessionStorage.step = '2'; location = '/home'">Sign in</button>`;
const HOME = `<title>Bank</title><h1></h1><script>document.querySelector('h1').textContent = [document.cookie, localStorage.theme, sessionStorage.step].join(' ')</script>`;

describe("a window for a private browser", { timeout: 60_000 }, () => {
  const browsers = new HeadlessBrowsers({ hideWindow: true });
  const server = createServer((request, response) => { response.setHeader("content-type", "text/html").end(request.url === "/home" ? HOME : LOGIN); });
  let base: string;
  beforeAll(async () => {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  });
  afterAll(async () => {
    await browsers.closeAll();
    server.closeAllConnections();
    server.close();
  });

  it("opens only from its link, and brings the login back", async () => {
    let refId = "";
    await browsers.batch({ name: "bank", fields: { url: base } }, async (ref) => { refId = ref; });
    const window = await browsers.offerWindow(refId);
    try {
      expect(await window.finished({ url: "/" })).toBe(false);
      expect((await fetch(`${new URL(window.link).origin}/other`)).status).toBe(404);
      expect((await fetch(window.link)).status).toBe(200);
      expect(await window.finished({ url: "/home" })).toBe(false);
      const { page } = (window as unknown as { opened: { page: { click(selector: string): Promise<void>; close(): Promise<void> } } }).opened;
      await page.close();
      expect(await window.finished({ url: "/home" })).toBe(false);
      expect((await fetch(window.link)).status).toBe(200);
      await (window as unknown as { opened: { page: { click(selector: string): Promise<void> } } }).opened.page.click("button");
      await expect.poll(() => window.finished({ url: "/home" }), { timeout: 10_000 }).toBe(true);
    } finally {
      await window.close();
    }
    expect(JSON.stringify(await browsers.run("text", refId, { selector: "h1" }))).toContain("who=zed dark 2");
    await expect(fetch(window.link)).rejects.toThrow();
  });

  it("gives a waiting run the link, and goes on when the private tab itself gets there", async () => {
    let refId = "";
    await browsers.batch({ name: "run", fields: { url: base } }, async (ref) => { refId = ref; });
    const runs = new Runs({
      checkerFor: () => ({ action, ...fields }) => ({ action: action as string, fields }),
      hold: (at, work, signal) => browsers.batch({ refId: at.refId! }, work, signal),
      close: async () => {},
      tellUser: (ref, need) => offerWindow(browsers, ref, need),
    }, {});
    const run = runs.begin({ workflow: parseWorkflow({ name: "x", steps: [{ action: "pause", need: "Sign in", text: "who=zed" }, { action: "text", selector: "h1" }] }, "x"), given: {}, refId, allowSubmits: false });
    const { state, text } = await runs.wait(run);
    expect(state).toBe("waiting");
    const link = /http:\S+[0-9a-f]{48}/.exec(text)![0];
    expect((await fetch(link)).status).toBe(200);
    await browsers.run("click", refId, { selector: "button" }).catch(() => {});
    const done = await runs.wait(run, undefined, true);
    expect(done.state, done.text).toBe("done");
    expect(done.text).toContain("who=zed dark 2");
  });
});
