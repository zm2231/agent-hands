import { homedir } from "node:os";
import { join } from "node:path";
import type { Socket } from "node:net";
import type { Command, Launch } from "./args.js";

export interface Greeting { hello: string }
export interface Request { session: string; launch: Launch; command: Command }
export type Reply = { data: Record<string, unknown>; notes: string[] } | { error: string } | { notStarted: true };

export const homeDir = () => process.env.AGENT_HANDS_BROWSER_DIR || join(homedir(), ".agent-hands");
export const socketPath = () => process.platform === "win32" ? `\\\\.\\pipe\\z-agent-browser-${homeDir().replace(/[^\w]/g, "-")}` : join(homeDir(), "browser.sock");
export const lockPath = () => join(homeDir(), "browser.lock");
export const logPath = () => join(homeDir(), "browser.log");

export const sendLine = (socket: Socket, message: Greeting | Request | Reply) => socket.write(`${JSON.stringify(message)}\n`);

export function onLine(socket: Socket, handle: (message: unknown) => void): void {
  let parts: string[] = [];
  socket.setEncoding("utf8");
  socket.on("data", (chunk: string) => {
    for (let end = chunk.indexOf("\n"); end >= 0; end = chunk.indexOf("\n")) {
      const line = parts.join("") + chunk.slice(0, end);
      parts = [];
      chunk = chunk.slice(end + 1);
      handle(JSON.parse(line));
    }
    if (chunk) parts.push(chunk);
  });
}
