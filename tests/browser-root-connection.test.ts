import { afterEach, describe, expect, it } from "vitest";
import { closeBrowserConnection, ensureRoot } from "../src/browser/surface.js";
import { createFakeCDP } from "./fake-cdp.js";

afterEach(closeBrowserConnection);

describe("root connection", () => {
  it("connects once for concurrent first calls", async () => {
    let connects = 0;
    const connect = async () => {
      connects++;
      await new Promise((r) => setTimeout(r, 10));
      return { client: createFakeCDP(), extensionConnection: null };
    };

    const clients = await Promise.all(Array.from({ length: 10 }, () => ensureRoot(connect)));

    expect(connects).toBe(1);
    expect(new Set(clients).size).toBe(1);
  });

  it("tries again after a failed connect", async () => {
    await expect(ensureRoot(async () => { throw new Error("no Chrome"); })).rejects.toThrow("no Chrome");
    const client = createFakeCDP();
    expect(await ensureRoot(async () => ({ client, extensionConnection: null }))).toBe(client);
  });

  it("closes a connection that finishes after stop, and keeps the next one", async () => {
    let finish = () => {};
    let closed = false;
    const late = createFakeCDP();
    late.on("close", () => { closed = true; });
    const starting = ensureRoot(() => new Promise((resolve) => { finish = () => resolve({ client: late, extensionConnection: null }); }));
    const rejected = expect(starting).rejects.toThrow("stopped while it was starting");

    await closeBrowserConnection();
    const next = createFakeCDP();
    expect(await ensureRoot(async () => ({ client: next, extensionConnection: null }))).toBe(next);
    finish();
    await rejected;

    expect(closed).toBe(true);
    expect(await ensureRoot(async () => { throw new Error("should reuse"); })).toBe(next);
  });
});
