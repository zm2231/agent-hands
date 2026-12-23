import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { closeBrowserConnection, computeRefId, createBrowserSurface, ensureRoot, resolveTargetId } from "../src/browser/surface.js";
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

async function waitForToken(directory: string): Promise<void> {
  await vi.waitFor(async () => expect(await readdir(directory)).toHaveLength(1), { timeout: 10_000 });
}

function startBrowser(child: { stdin: NodeJS.WritableStream }): void {
  const send = (message: object) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  send({ id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } } });
  send({ method: "notifications/initialized" });
  send({ id: 2, method: "tools/call", params: { name: "browser", arguments: { action: "start" } } });
}

describe("stopping a pending connection", () => {
  const root: string[] = [];
  const pendingEnv = async () => {
    const directory = await mkdtemp(join(tmpdir(), "agent-hands-pending-"));
    root.push(directory);
    return {
      controllers: join(directory, "controllers"),
      env: {
        AGENT_HANDS_BROWSER_TRANSPORT: "extension",
        AGENT_HANDS_BROWSER_BROKER_SOCKET: join(directory, "absent.sock"),
        AGENT_HANDS_BROWSER_CONTROLLER_DIR: join(directory, "controllers"),
      },
    };
  };
  afterEach(async () => {
    vi.unstubAllEnvs();
    for (const directory of root.splice(0)) await rm(directory, { recursive: true, force: true });
  });

  it("the stop action ends it at once and removes its token", async () => {
    const { controllers, env } = await pendingEnv();
    for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
    const surface = createBrowserSurface();
    const call = (action: string) => surface.handle("browser", { action }, {} as Parameters<typeof surface.handle>[2]);
    const starting = call("start");
    await waitForToken(controllers);

    const began = Date.now();
    expect((await call("stop")).isError).toBe(false);

    expect(Date.now() - began).toBeLessThan(1_000);
    expect((await starting).isError).toBe(true);
    expect(await readdir(controllers)).toEqual([]);
  });

  it("stop ends a handshake the broker never answers", async () => {
    const { controllers, env } = await pendingEnv();
    for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
    const sockets: Socket[] = [];
    const silent = createServer((socket) => { sockets.push(socket); });
    await new Promise<void>((resolve) => silent.listen(env.AGENT_HANDS_BROWSER_BROKER_SOCKET, resolve));
    const starting = ensureRoot();
    const rejected = expect(starting).rejects.toThrow("stopped while it was starting");
    await vi.waitFor(() => expect(sockets).toHaveLength(1));
    const hungUp = new Promise((resolve) => sockets[0].once("close", resolve));
    sockets[0].resume();

    await closeBrowserConnection();

    await rejected;
    await hungUp;
    expect(await readdir(controllers)).toEqual([]);
    await new Promise((resolve) => silent.close(resolve));
  });

  it("ends a remote-debugging connection Chrome has not answered", async () => {
    const silent = createServer(() => {});
    await new Promise<void>((resolve) => silent.listen(0, "127.0.0.1", resolve));
    const { port } = silent.address() as { port: number };
    const { createCDPClient } = await import("../src/browser/cdp/websocket.js");
    const starting = ensureRoot(async (signal) => ({ client: await createCDPClient(`ws://127.0.0.1:${port}`, signal), extensionConnection: null }));
    const rejected = expect(starting).rejects.toThrow("stopped while it was starting");

    const began = Date.now();
    await closeBrowserConnection();
    await rejected;

    expect(Date.now() - began).toBeLessThan(1_000);
    await new Promise((resolve) => silent.close(resolve));
  });

  it("process shutdown reports a token it cannot remove", async () => {
    const { controllers, env } = await pendingEnv();
    const broker = createServer((socket) => {
      socket.once("data", (chunk) => {
        const body = Buffer.from(JSON.stringify({ ...JSON.parse(chunk.subarray(4).toString()), ok: true }));
        const size = Buffer.alloc(4);
        size.writeUInt32LE(body.length);
        socket.write(Buffer.concat([size, body]));
        socket.resume();
      });
    });
    await new Promise<void>((resolve) => broker.listen(env.AGENT_HANDS_BROWSER_BROKER_SOCKET, resolve));
    const child = spawn(process.execPath, ["dist/index.js"], { env: { ...process.env, ...env }, stdio: ["pipe", "pipe", "pipe"] });
    const exited = new Promise((resolve) => child.on("exit", resolve));
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    startBrowser(child);
    await vi.waitFor(() => expect(stdout).toContain("Browser already attached."), { timeout: 10_000 });
    const [token] = await readdir(controllers);
    await rm(join(controllers, token));
    await mkdir(join(controllers, token));

    child.kill("SIGTERM");

    expect(await exited).toBe(0);
    expect(stderr).toContain("Browser extension cleanup failed");
    expect(stderr).not.toContain("UnhandledPromiseRejection");
    await new Promise((resolve) => broker.close(resolve));
  }, 20_000);

  it("process shutdown removes the token", async () => {
    const { controllers, env } = await pendingEnv();
    const child = spawn(process.execPath, ["dist/index.js"], { env: { ...process.env, ...env }, stdio: ["pipe", "ignore", "ignore"] });
    const exited = new Promise((resolve) => child.on("exit", resolve));
    startBrowser(child);
    await waitForToken(controllers);

    child.kill("SIGTERM");
    await exited;

    expect(await readdir(controllers)).toEqual([]);
  }, 20_000);
});

describe("extension tab ids", () => {
  it("stay valid when neighbouring tabs open, and never resolve to a neighbour", () => {
    const ref = computeRefId("856746045", ["856746045"]);
    expect(resolveTargetId(ref, [{ targetId: "856746045" }, { targetId: "856746046" }])).toBe("856746045");
    expect(() => resolveTargetId("85674604", [{ targetId: "856746046" }])).toThrow("No target matching");
    expect(() => resolveTargetId("85674604", [{ targetId: "856746046" }, { targetId: "856746047" }])).toThrow("No target matching");
  });
});
