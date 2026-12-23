import { spawn } from "node:child_process";
import { closeSync, fstatSync, mkdirSync, openSync, readFileSync } from "node:fs";
import net from "node:net";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { runningVersion } from "../version.js";
import { homeDir, logPath, onLine, sendLine, socketPath, type Greeting, type Reply, type Request } from "./channel.js";

const START_MS = 15_000;
const RESTART_MS = 250;
const NEVER_STARTS = new Set(["close", "status", "session list"]);
const NOT_RUNNING: Record<string, Record<string, unknown>> = { close: { closed: false, running: false }, status: { launched: false }, "session list": { sessions: [] } };

export async function request(message: Request): Promise<Reply> {
  const { name } = message.command;
  const until = Date.now() + START_MS;
  let starting: Promise<void> | undefined;
  for (;;) {
    const reply = await attempt(message, until);
    if (reply) return reply;
    if (NEVER_STARTS.has(name)) return { data: NOT_RUNNING[name], notes: [] };
    if (Date.now() > until) throw notAnswering();
    starting ??= start().then(() => pause(RESTART_MS)).finally(() => { starting = undefined; });
    await Promise.race([starting.then(() => new Promise(() => {})), pause(25)]);
  }
}

const pause = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });
const notAnswering = () => new Error(`The browser's background process did not answer within ${START_MS / 1_000} s. If this goes on, end the process that holds ${socketPath()}, then repeat.`);

function attempt(message: Request, until: number): Promise<Reply | undefined> {
  return new Promise((resolve, reject) => {
    let sent = false;
    let answered = false;
    const socket = net.connect(socketPath());
    const silent = setTimeout(() => {
      reject(notAnswering());
      socket.destroy();
    }, Math.max(until - Date.now(), 0));
    socket.on("error", (error: NodeJS.ErrnoException) => {
      if (!sent && (error.code === "EACCES" || error.code === "EPERM")) reject(error);
    });
    socket.on("close", () => {
      clearTimeout(silent);
      if (answered) return;
      if (sent) reject(new Error(`The browser stopped before it answered, so "${message.command.name}" may or may not have happened. Its session is gone: open the page again and check before you repeat it.`));
      else resolve(undefined);
    });
    onLine(socket, (line) => {
      if (sent) {
        answered = true;
        resolve(line as Reply);
        socket.end();
        return;
      }
      const { hello } = line as Greeting;
      const version = runningVersion();
      if (hello !== version && !NEVER_STARTS.has(message.command.name)) {
        answered = true;
        socket.destroy();
        reject(new Error(`Sessions opened by version ${hello} are still running, and this is ${version}. End them all with: z-agent-browser close --all`));
        return;
      }
      sent = true;
      clearTimeout(silent);
      sendLine(socket, message);
    });
  });
}

function start(): Promise<void> {
  mkdirSync(homeDir(), { recursive: true, mode: 0o700 });
  const log = openSync(logPath(), "a", 0o600);
  const before = fstatSync(log).size;
  const child = spawn(process.execPath, [fileURLToPath(new URL("./background.js", import.meta.url))], { detached: true, stdio: ["ignore", "ignore", log], cwd: homedir() });
  closeSync(log);
  child.unref();
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code) => {
      if (!code) resolve();
      else reject(new Error(`The browser's background process could not start.\n${readFileSync(logPath(), "utf8").slice(before).trim().slice(-1_000)}`));
    });
  });
}
