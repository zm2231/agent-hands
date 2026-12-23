import { spawn } from "node:child_process";
import { closeSync, mkdirSync, openSync, readFileSync } from "node:fs";
import net from "node:net";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { runningVersion } from "../version.js";
import { homeDir, logPath, onLine, sendLine, socketPath, type Greeting, type Reply, type Request } from "./channel.js";

const START_MS = 15_000;
const NEVER_STARTS = new Set(["close", "status", "session list"]);
const NOT_RUNNING: Record<string, Record<string, unknown>> = { close: { closed: false }, status: { launched: false }, "session list": { sessions: [] } };

export async function request(message: Request): Promise<Reply> {
  const { name } = message.command;
  const until = Date.now() + START_MS;
  for (let started = false; ;) {
    const reply = await attempt(message);
    if (reply) return reply;
    if (NEVER_STARTS.has(name)) return { data: NOT_RUNNING[name], notes: [] };
    if (Date.now() > until) throw new Error(`The browser's background process did not start.${lastWords()}`);
    if (!started) start();
    started = true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

function attempt(message: Request): Promise<Reply | undefined> {
  return new Promise((resolve, reject) => {
    let sent = false;
    let answered = false;
    const socket = net.connect(socketPath());
    socket.on("error", (error: NodeJS.ErrnoException) => {
      if (!sent && (error.code === "EACCES" || error.code === "EPERM")) reject(error);
    });
    socket.on("close", () => {
      if (answered) return;
      if (sent) reject(new Error("The browser closed before it answered."));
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
      sendLine(socket, message);
    });
  });
}

function start(): void {
  mkdirSync(homeDir(), { recursive: true, mode: 0o700 });
  const log = openSync(logPath(), "w", 0o600);
  spawn(process.execPath, [fileURLToPath(new URL("./background.js", import.meta.url))], { detached: true, stdio: ["ignore", "ignore", log], cwd: homedir() }).unref();
  closeSync(log);
}

function lastWords(): string {
  try {
    const text = readFileSync(logPath(), "utf8").trim();
    return text ? `\n${text.slice(-1_000)}` : "";
  } catch {
    return "";
  }
}
