import { spawn } from "node:child_process";

const COMMAND_MS = 10_000;

export function runNotifyCommand(need: string, command = process.env.AGENT_HANDS_NOTIFY_COMMAND): Promise<boolean> {
  if (!command) return Promise.resolve(false);
  return new Promise((resolve) => {
    const child = spawn("/bin/sh", ["-c", `${command} "$1"`, "sh", need], { stdio: "ignore", timeout: COMMAND_MS });
    child.once("error", () => resolve(false));
    child.once("exit", (code) => resolve(code === 0));
  });
}
