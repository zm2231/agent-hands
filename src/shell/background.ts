import { chmodSync, mkdirSync, rmSync, statSync } from "node:fs";
import net from "node:net";
import { runningVersion } from "../version.js";
import { homeDir, onLine, sendLine, socketPath, type Request } from "./channel.js";
import { takeLock } from "./lock.js";
import { withoutSecrets } from "./secrets.js";
import { Sessions } from "./sessions.js";

const UNUSED_MS = 10_000;
const CHECK_MS = 5_000;
const REPLY_MS = 1_000;

const path = socketPath();
const version = runningVersion();
const connections = new Set<net.Socket>();
let own: number | undefined;
let used = false;
let stopping = false;

const sessions = new Sessions({ emptied: leaveIfEmpty });
const server = net.createServer((socket) => {
  if (stopping) return void socket.destroy();
  connections.add(socket);
  const gone = new AbortController();
  socket.on("error", () => {});
  socket.on("close", () => {
    connections.delete(socket);
    gone.abort();
    leaveIfEmpty();
  });
  onLine(socket, (message) => {
    if (stopping) {
      sendLine(socket, { notStarted: true });
      return void socket.end();
    }
    used = true;
    const { session, launch, command } = message as Request;
    sessions.run(session, launch, command, gone.signal)
      .catch((error: unknown) => ({ error: withoutSecrets(error) }))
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

async function stop(): Promise<void> {
  if (stopping) return;
  stopping = true;
  await sessions.closeAll().catch((error) => console.error(withoutSecrets(error)));
  for (const until = Date.now() + REPLY_MS; connections.size > 0 && Date.now() < until;) await new Promise((resolve) => setTimeout(resolve, 10));
  leave();
}

async function listen(): Promise<void> {
  if (process.platform !== "win32") rmSync(path, { force: true });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, resolve);
  });
  own = inode();
}

mkdirSync(homeDir(), { recursive: true, mode: 0o700 });
if (process.platform !== "win32") chmodSync(homeDir(), 0o700);
for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.on(signal, () => void stop());
if (!await takeLock()) process.exit(0);
await listen();
setTimeout(() => {
  used = true;
  leaveIfEmpty();
}, UNUSED_MS);
setInterval(() => { if (inode() !== own) void stop(); }, CHECK_MS).unref();
