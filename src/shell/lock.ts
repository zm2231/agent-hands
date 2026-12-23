import { createHash } from "node:crypto";
import { constants, openSync, realpathSync } from "node:fs";
import net from "node:net";
import { homeDir, lockPath } from "./channel.js";

// macOS open(2): take the lock while opening. Node has no name for it.
const O_EXLOCK = 0x20;

/** Holds until this process ends, however it ends. False when another process holds it. */
export async function takeLock(): Promise<boolean> {
  if (process.platform === "darwin") {
    try {
      openSync(lockPath(), constants.O_RDWR | constants.O_CREAT | constants.O_NONBLOCK | O_EXLOCK, 0o600);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EAGAIN") return false;
      throw error;
    }
  }
  const name = `z-agent-browser-${process.getuid?.()}-${createHash("sha256").update(realpathSync(homeDir())).digest("hex").slice(0, 32)}`;
  return new Promise((resolve, reject) => {
    const holder = net.createServer((socket) => socket.destroy());
    holder.once("error", (error: NodeJS.ErrnoException) => error.code === "EADDRINUSE" ? resolve(false) : reject(error));
    holder.listen(process.platform === "win32" ? `\\\\.\\pipe\\${name}` : `\0${name}`, () => resolve(true));
    holder.unref();
  });
}
