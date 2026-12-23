import { chmodSync, mkdirSync, renameSync, rmSync, statSync } from "node:fs";
import net from "node:net";
import { runningVersion } from "../version.js";
import { homeDir, onLine, sendLine, socketPath, type Request } from "./channel.js";
import { Sessions } from "./sessions.js";

const UNUSED_MS = 10_000;
const CHECK_MS = 5_000;

const path = socketPath();
const version = runningVersion();
const connections = new Set<net.Socket>();
let own: number | undefined;
let used = false;

const sessions = new Sessions({ emptied: leaveIfEmpty });
const server = net.createServer((socket) => {
  connections.add(socket);
  const gone = new AbortController();
  socket.on("error", () => {});
  socket.on("close", () => {
    connections.delete(socket);
    gone.abort();
    leaveIfEmpty();
  });
  onLine(socket, (message) => {
    used = true;
    const { session, launch, command } = message as Request;
    sessions.run(session, launch, command, gone.signal)
      .catch((error: unknown) => ({ error: error instanceof Error ? error.message : String(error) }))
      .then((reply) => {
        sendLine(socket, reply);
        socket.end();
      });
  });
  sendLine(socket, { hello: version });
});

function inode(): number | undefined {
  return process.platform === "win32" ? undefined : statSync(path, { throwIfNoEntry: false })?.ino;
}

function leaveIfEmpty(): void {
  if (used && connections.size === 0 && sessions.empty) leave();
}

function leave(): never {
  // Closing removes whatever socket file has this name, so only do it to our own.
  if (inode() === own) server.close();
  process.exit(0);
}

let stopping = false;
async function stop(): Promise<void> {
  if (stopping) return;
  stopping = true;
  await sessions.closeAll().catch((error) => console.error(error));
  leave();
}

async function answers(): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = net.connect(path);
    probe.on("connect", () => { probe.destroy(); resolve(true); });
    probe.on("error", () => resolve(false));
  });
}

async function listen(): Promise<void> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const before = inode();
    const error = await new Promise<NodeJS.ErrnoException | undefined>((resolve) => {
      server.once("error", resolve);
      server.listen(path, () => resolve(undefined));
    });
    server.removeAllListeners("error");
    if (!error) {
      own = inode();
      return;
    }
    if (error.code !== "EADDRINUSE") throw error;
    if (await answers()) process.exit(0);
    if (before !== undefined && inode() === before) {
      const stale = `${path}.${process.pid}`;
      renameSync(path, stale);
      rmSync(stale, { force: true });
    }
  }
  throw new Error(`Could not listen on ${path}.`);
}

mkdirSync(homeDir(), { recursive: true, mode: 0o700 });
if (process.platform !== "win32") chmodSync(homeDir(), 0o700);
for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.on(signal, () => void stop());
await listen();
setTimeout(() => { if (!used && connections.size === 0) leave(); }, UNUSED_MS);
setInterval(() => { if (inode() !== own) void stop(); }, CHECK_MS).unref();
