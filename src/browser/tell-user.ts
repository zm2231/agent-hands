import { spawn } from "node:child_process";
import type { UserHelp } from "./runs.js";
import type { UserWindow } from "./user-window.js";

const COMMAND_MS = 10_000;

export function runNotifyCommand(need: string, link = "", command = process.env.AGENT_HANDS_NOTIFY_COMMAND): Promise<boolean> {
  if (!command) return Promise.resolve(false);
  return new Promise((resolve) => {
    const child = spawn("/bin/sh", ["-c", `${command} "$1"`, "sh", need], { stdio: "ignore", timeout: COMMAND_MS, env: { ...process.env, AGENT_HANDS_LINK: link } });
    child.once("error", () => resolve(false));
    child.once("exit", (code) => resolve(code === 0));
  });
}

export async function offerWindow(from: { offerWindow(refId: string): Promise<UserWindow> }, refId: string, need: string): Promise<UserHelp> {
  const window = await from.offerWindow(refId);
  return {
    told: await runNotifyCommand(need, window.link),
    link: window.link,
    finishedElsewhere: (condition) => window.finished(condition),
    clear: () => void window.close().catch(() => {}),
  };
}
