import { setTimeout as pause } from "node:timers/promises";
import { afterEach, describe, expect, it } from "vitest";
import { FrontApp } from "../src/browser/cdp/front-app.js";

const CHROME = "com.google.Chrome";
const EDITOR = "com.example.editor";
const made: FrontApp[] = [];

function user(front: string | null) {
  const mac = { now: front, activated: [] as string[] };
  const app = new FrontApp({
    front: async () => mac.now,
    activate: async (bundleId) => { mac.activated.push(bundleId); mac.now = bundleId; },
  });
  made.push(app);
  return { mac, app };
}

describe("keeping the user's app in front", () => {
  afterEach(() => { for (const app of made.splice(0)) app.stop(); });

  it("puts the app back when a page's new tab brings Chrome forward", async () => {
    const { mac, app } = user(EDITOR);
    app.watch();
    await pause(20);
    mac.now = CHROME;
    await app.restore();
    expect(mac.activated).toEqual([EDITOR]);
  });

  it("remembers the app when it looks between Chrome coming forward and the tab being reported", async () => {
    const { mac, app } = user(EDITOR);
    app.watch();
    await pause(180);
    mac.now = CHROME;
    await pause(60);
    await app.restore();
    expect(mac.activated).toEqual([EDITOR]);
  });

  it("waits for Chrome to come forward when the tab is reported first", async () => {
    const { mac, app } = user(EDITOR);
    app.watch();
    await pause(20);
    const restored = app.restore();
    await pause(20);
    expect(mac.activated).toEqual([]);
    mac.now = CHROME;
    await restored;
    expect(mac.activated).toEqual([EDITOR]);
  });

  it("follows the user to another app while it waits", async () => {
    const { mac, app } = user(EDITOR);
    app.watch();
    await pause(20);
    const restored = app.restore();
    mac.now = "com.example.mail";
    await pause(50);
    mac.now = CHROME;
    await restored;
    expect(mac.activated).toEqual(["com.example.mail"]);
  });

  it("puts nothing back once it is stopped", async () => {
    const { mac, app } = user(EDITOR);
    app.watch();
    await pause(20);
    const restored = app.restore();
    app.stop();
    mac.now = CHROME;
    await restored;
    expect(mac.activated).toEqual([]);
  });

  it("puts one app back once when several tabs open together", async () => {
    const { mac, app } = user(EDITOR);
    app.watch();
    await pause(20);
    mac.now = CHROME;
    await Promise.all([app.restore(), app.restore(), app.restore()]);
    expect(mac.activated).toEqual([EDITOR]);
  });

  it("leaves the user in Chrome when they were there, or went there themselves", async () => {
    const there = user(CHROME);
    there.app.watch();
    await pause(20);
    await there.app.restore();
    expect(there.mac.activated).toEqual([]);

    const went = user(EDITOR);
    went.app.watch();
    await pause(20);
    went.mac.now = CHROME;
    await pause(450);
    await went.app.restore();
    expect(went.mac.activated).toEqual([]);
  });

  it("does nothing when Chrome stays behind, or no app was seen first", async () => {
    const behind = user(EDITOR);
    behind.app.watch();
    await pause(20);
    await behind.app.restore();
    expect(behind.mac.activated).toEqual([]);

    const unseen = user(CHROME);
    await unseen.app.restore();
    expect(unseen.mac.activated).toEqual([]);
  });
});
