import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { HeadlessBrowsers } from "../src/browser/headless.js";
import { Runs } from "../src/browser/runs.js";
import { offerWindow } from "../src/browser/tell-user.js";
import { withChanges } from "../src/browser/user-window.js";
import { parseWorkflow } from "../src/browser/workflow-file.js";

const LOGIN = `<title>Bank</title><button onclick="document.cookie = 'who=zed'; localStorage.theme = 'dark'; sessionStorage.step = '2'; sessionStorage.removeItem('waiting'); location = '/home'">Sign in</button>`;
const HOME = `<title>Bank</title><h1></h1><script>document.querySelector('h1').textContent = [document.cookie, localStorage.theme, sessionStorage.step, sessionStorage.waiting].join(' ')</script>`;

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
    await browsers.run("evaluate", refId, { expression: "sessionStorage.waiting = 'code'" });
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
    const shown = JSON.stringify(await browsers.run("text", refId, { selector: "h1" }));
    expect(shown).toContain("who=zed dark 2");
    expect(shown).not.toContain("code");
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

  type Inside = { opened: { page: { click(selector: string): Promise<void>; evaluate(script: string): Promise<unknown> } } };

  it("keeps what other tabs signed in to while the window was open", async () => {
    const refs: string[] = [];
    for (let tab = 0; tab < 2; tab++) await browsers.batch({ name: "two", fields: { url: base } }, async (ref) => { refs.push(ref); });
    await browsers.run("evaluate", refs[1], { expression: "document.cookie = 'old=1'; localStorage.gone = '1'; localStorage.kept = 'before'; navigator.storage.getDirectory().then((dir) => dir.getFileHandle('notes', { create: true })).then(() => 'made')" });
    const window = await browsers.offerWindow(refs[0]);
    try {
      expect((await fetch(window.link)).status).toBe(200);
      await browsers.run("evaluate", refs[1], { expression: "document.cookie = 'other=here'; localStorage.kept = 'after'" });
      const { page } = (window as unknown as Inside).opened;
      await page.evaluate("document.cookie = 'old=; max-age=0'; localStorage.removeItem('gone')");
      await page.click("button");
      await expect.poll(() => window.finished({ url: "/home" }), { timeout: 10_000 }).toBe(true);
    } finally {
      await window.close();
    }
    const kept = JSON.stringify(await browsers.run("evaluate", refs[1], { expression: "document.cookie + ' ' + localStorage.kept + ' ' + localStorage.theme + ' ' + localStorage.gone" }));
    expect(kept).toContain("other=here");
    expect(kept).toContain("who=zed");
    expect(kept).not.toContain("old=");
    expect(kept).toContain("after dark undefined");
    expect(JSON.stringify(await browsers.run("evaluate", refs[1], { expression: "navigator.storage.getDirectory().then((dir) => dir.getFileHandle('notes')).then((file) => file.name)" }))).toContain("notes");
  });

  it("brings back a login kept in a database in the page", async () => {
    const refs: string[] = [];
    for (let tab = 0; tab < 2; tab++) await browsers.batch({ name: "db", fields: { url: base } }, async (ref) => { refs.push(ref); });
    const write = (key: string) => `new Promise((done) => { const open = indexedDB.open(${JSON.stringify(key)}, 1); open.onupgradeneeded = () => open.result.createObjectStore("s"); open.onsuccess = () => { const put = open.result.transaction("s", "readwrite"); put.objectStore("s").put(${JSON.stringify(key)}, "k"); put.oncomplete = () => { open.result.close(); done("ok"); }; }; })`;
    const window = await browsers.offerWindow(refs[0]);
    try {
      expect((await fetch(window.link)).status).toBe(200);
      await browsers.run("evaluate", refs[1], { expression: `${write("other")}.then(() => { localStorage.mine = "yes"; })` });
      const { page } = (window as unknown as Inside).opened;
      await page.evaluate(write("login"));
      await page.click("button");
      await expect.poll(() => window.finished({ url: "/home" }), { timeout: 10_000 }).toBe(true);
    } finally {
      await window.close();
    }
    const found = JSON.stringify(await browsers.run("evaluate", refs[0], { expression: "indexedDB.databases().then((all) => all.map(({ name }) => name).sort().join() + ' ' + localStorage.mine + ' ' + localStorage.theme)" }));
    expect(found).toContain("login,other yes dark");
  });

  it("does not go on when the private browser does not show what the window did", async () => {
    let refId = "";
    await browsers.batch({ name: "lost", fields: { url: base } }, async (ref) => { refId = ref; });
    const runs = new Runs({
      checkerFor: () => ({ action, ...fields }) => ({ action: action as string, fields }),
      hold: (at, work, signal) => browsers.batch({ refId: at.refId! }, work, signal),
      close: async () => {},
      tellUser: async () => ({ told: true, finishedElsewhere: async () => true, clear() {} }),
    }, {});
    const run = runs.begin({ workflow: parseWorkflow({ name: "x", steps: [{ action: "pause", need: "Sign in", text: "Never" }, { action: "reload" }] }, "x"), given: {}, refId, allowSubmits: false });
    await runs.wait(run);
    const { state, text } = await runs.wait(run, undefined, true);
    expect(state).toBe("failed");
    expect(text).toContain("the private browser does not show it");
    expect(text).toContain("from 2");
  });

  it.each(["SIGTERM", "SIGKILL"])("leaves no window or folder behind after %s", async (end) => {
    const dir = mkdtempSync(join(tmpdir(), "ah-window-end-"));
    const script = `import { HeadlessBrowsers } from ${JSON.stringify(join(import.meta.dirname, "../dist/browser/headless.js"))};
      const browsers = new HeadlessBrowsers({ hideWindow: true });
      let ref; await browsers.batch({ name: "end", fields: { url: ${JSON.stringify(base)} } }, async (id) => { ref = id; });
      const window = await browsers.offerWindow(ref); await fetch(window.link); console.log("open"); setInterval(() => {}, 1000);`;
    const child = spawn(process.execPath, ["--input-type=module", "-e", script], { env: { ...process.env, TMPDIR: dir }, stdio: ["ignore", "pipe", "inherit"] });
    await once(child.stdout, "data");
    const folders = () => readdirSync(dir).filter((name) => /agent-hands|^bt-|playwright/.test(name));
    expect(folders().some((name) => name.startsWith("agent-hands-window"))).toBe(true);
    child.kill(end as NodeJS.Signals);
    await expect.poll(folders, { timeout: 15_000 }).toEqual([]);
    expect(execFileSync("ps", ["-axww", "-o", "args="], { encoding: "utf8" })).not.toContain(dir);
    rmSync(dir, { recursive: true, force: true });
  });

  it("applies only what changed", () => {
    const item = (name: string, value: string) => ({ name, value });
    expect(withChanges([item("a", "new"), item("b", "1"), item("c", "1")], [item("a", "1"), item("b", "1"), item("c", "1")], [item("a", "1"), item("c", "2")], ({ name }) => name)).toEqual([item("a", "new"), item("c", "2")]);
  });
});
