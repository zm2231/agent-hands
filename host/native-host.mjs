#!/usr/bin/env node
import { createConnection, createServer } from "node:net";
import { chmod, rm } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

const MAX_EXTENSION_TO_HOST_BYTES = 64 * 1024 * 1024;
const MAX_HOST_TO_EXTENSION_BYTES = 1024 * 1024;
const MAX_UNREAD_BYTES = 4 * MAX_EXTENSION_TO_HOST_BYTES;
const socketPath = process.env.AGENT_HANDS_BROWSER_BROKER_SOCKET ?? join(process.env.XDG_RUNTIME_DIR ?? tmpdir(), "agent-hands-browser.sock");
const controllerDirectory = process.env.AGENT_HANDS_BROWSER_CONTROLLER_DIR ?? join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "agent-hands", "browser-host.d");
const controllers = new Map();
const sockets = new Set();
const waitingForChrome = new Set();
const removals = new Set();

function frame(value, maxBytes) {
  const body = Buffer.from(JSON.stringify(value));
  if (body.length > maxBytes) throw new Error("Native messaging frame exceeds its allowed size.");
  const output = Buffer.allocUnsafe(4 + body.length);
  output.writeUInt32LE(body.length, 0);
  body.copy(output, 4);
  return output;
}

function readFrames(stream, maxBytes, handler, onInvalid) {
  let chunks = [];
  let received = 0;
  let needed = 4;
  stream.on("data", (chunk) => {
    chunks.push(chunk);
    received += chunk.length;
    if (received < needed) return;
    let buffered = Buffer.concat(chunks);
    try {
      while (buffered.length >= 4) {
        const size = buffered.readUInt32LE(0);
        if (size > maxBytes) throw new Error("Native messaging frame exceeds its allowed size.");
        needed = size + 4;
        if (buffered.length < needed) break;
        const body = buffered.subarray(4, size + 4);
        buffered = buffered.subarray(needed);
        needed = 4;
        handler(JSON.parse(body.toString("utf8")));
      }
    } catch { onInvalid(); }
    chunks = [buffered];
    received = buffered.length;
  });
}

function sendNative(message) {
  return process.stdout.write(frame(message, MAX_HOST_TO_EXTENSION_BYTES));
}

function removeToken(controllerId) {
  const removal = rm(join(controllerDirectory, `${controllerId}.json`), { force: true })
    .catch((error) => console.error(`Could not remove a controller token: ${error.message}`))
    .finally(() => removals.delete(removal));
  removals.add(removal);
}

function disconnectController(controllerId) {
  if (!controllers.delete(controllerId)) return;
  removeToken(controllerId);
  sendNative({ kind: "control", op: "disconnect", controllerId });
}

function authenticatedController(message) {
  if (message.kind !== "auth" || !/^[a-f0-9]{32}$/.test(message.controllerId ?? "") || typeof message.token !== "string") return false;
  try {
    const record = JSON.parse(readFileSync(join(controllerDirectory, `${message.controllerId}.json`), "utf8"));
    return typeof record.token === "string" && record.token === message.token;
  } catch {
    return false;
  }
}

async function activeBroker() {
  return await new Promise((resolve) => {
    const socket = createConnection(socketPath);
    socket.once("connect", () => { socket.destroy(); resolve(true); });
    socket.once("error", () => { socket.destroy(); resolve(false); });
  });
}

if (await activeBroker()) process.exit(0);
let rebound = false;
const server = createServer((socket) => {
  let controllerId;
  sockets.add(socket);
  readFrames(socket, MAX_EXTENSION_TO_HOST_BYTES, (message) => {
    if (!controllerId) {
      if (!authenticatedController(message) || controllers.has(message.controllerId)) return socket.destroy();
      controllerId = message.controllerId;
      controllers.set(controllerId, socket);
      socket.write(frame({ kind: "auth", controllerId, ok: true }, MAX_EXTENSION_TO_HOST_BYTES));
      return;
    }
    if (message.controllerId !== controllerId) return socket.destroy();
    try {
      if (sendNative(message)) return;
      waitingForChrome.add(socket);
      socket.pause();
    } catch (error) {
      const { id, kind, op } = message;
      socket.write(frame({ id, kind, op, controllerId, ok: false, error: { code: -32000, message: error.message } }, MAX_EXTENSION_TO_HOST_BYTES));
    }
  }, () => socket.destroy());
  socket.on("error", () => socket.destroy());
  socket.once("end", () => socket.destroy());
  socket.once("close", () => {
    sockets.delete(socket);
    waitingForChrome.delete(socket);
    if (controllerId) disconnectController(controllerId);
  });
});
server.on("error", async (error) => {
  if (error.code === "EADDRINUSE" && !rebound) {
    rebound = true;
    if (await activeBroker()) process.exit(0);
    await rm(socketPath, { force: true });
    server.listen(socketPath, () => void chmod(socketPath, 0o600).catch(() => server.close(() => process.exit(1))));
    return;
  }
  process.exit(1);
});
server.once("close", () => { void rm(socketPath, { force: true }); });
server.listen(socketPath, async () => {
  try { await chmod(socketPath, 0o600); } catch { server.close(() => process.exit(1)); }
});

readFrames(process.stdin, MAX_EXTENSION_TO_HOST_BYTES, (message) => {
  if (typeof message.controllerId !== "string") return;
  const socket = controllers.get(message.controllerId);
  if (!socket?.writable) return;
  socket.write(frame(message, MAX_EXTENSION_TO_HOST_BYTES));
  if (socket.writableLength > MAX_UNREAD_BYTES) socket.destroy();
}, () => process.exit(1));
process.stdout.on("drain", () => {
  for (const socket of waitingForChrome) socket.resume();
  waitingForChrome.clear();
});

let closing = false;
async function shutDown() {
  if (closing) return;
  closing = true;
  const closed = new Promise((resolve) => server.close(resolve));
  const left = [...controllers.keys()];
  controllers.clear();
  for (const socket of sockets) socket.destroy();
  for (const controllerId of left) removeToken(controllerId);
  await Promise.all([closed, ...removals]);
  process.exit(0);
}
process.stdout.on("error", shutDown);
process.stdin.once("end", shutDown);
