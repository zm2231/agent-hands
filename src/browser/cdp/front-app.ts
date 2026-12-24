import { execFile } from "node:child_process";
import { setTimeout as pause } from "node:timers/promises";
import { promisify } from "node:util";

const BROWSERS = /^(com\.google\.Chrome|org\.chromium\.|com\.brave\.Browser|com\.microsoft\.edgemac|com\.vivaldi\.|com\.operasoftware\.|company\.thebrowser\.)/;
const LOOK_EVERY_MS = 200;
const LEFT_WITHIN_MS = 300;
const LOOK_FOR_MS = 3_000;
const RAISE_CHECKS = 3;
const CHECK_EVERY_MS = 40;

export interface Mac {
  front(): Promise<string | null>;
  activate(bundleId: string): Promise<void>;
}

const run = promisify(execFile);
const LSAPPINFO = "/usr/bin/lsappinfo";

function mac(): Mac {
  let process = "";
  let bundleId: string | null = null;
  return {
    front: async () => {
      const { stdout } = await run(LSAPPINFO, ["front"]);
      if (stdout !== process) {
        const info = await run(LSAPPINFO, ["info", "-only", "bundleID", stdout.trim()]);
        bundleId = /="([^"]+)"/.exec(info.stdout)?.[1] ?? null;
        process = stdout;
      }
      return bundleId;
    },
    activate: async (app) => { await run("/usr/bin/open", ["-b", app]); },
  };
}

/** Chrome raises its window whenever a page opens a tab, and an extension can't prevent it. */
export class FrontApp {
  private last: { app: string; at: number } | null = null;
  private lookUntil = 0;
  private looking = false;
  private restoring = false;
  private seeing = Promise.resolve(false);

  constructor(private readonly os: Mac | null = process.platform === "darwin" && process.env.AGENT_HANDS_KEEP_FRONT_APP !== "0" ? mac() : null) {}

  watch(): void {
    this.lookUntil = Date.now() + LOOK_FOR_MS;
    if (this.os && !this.looking) void this.look(this.os);
  }

  stop(): void {
    this.lookUntil = 0;
  }

  async restore(): Promise<void> {
    const { os } = this;
    if (!os || this.restoring) return;
    this.restoring = true;
    try {
      for (let check = 0; check < RAISE_CHECKS; check++) {
        if (!this.last || Date.now() - this.last.at > LEFT_WITHIN_MS) return;
        const chromeInFront = await this.see(os);
        if (Date.now() >= this.lookUntil || Date.now() - this.last.at > LEFT_WITHIN_MS) return;
        if (chromeInFront) return await os.activate(this.last.app).catch(() => {});
        await pause(CHECK_EVERY_MS, undefined, { ref: false });
      }
    } finally {
      this.restoring = false;
    }
  }

  private see(os: Mac): Promise<boolean> {
    this.seeing = this.seeing.then(() => this.read(os));
    return this.seeing;
  }

  private async read(os: Mac): Promise<boolean> {
    const app = await os.front().catch(() => null);
    if (!app) return false;
    if (BROWSERS.test(app)) return true;
    this.last = { app, at: Date.now() };
    return false;
  }

  private async look(os: Mac): Promise<void> {
    this.looking = true;
    while (Date.now() < this.lookUntil) {
      await this.see(os);
      await pause(LOOK_EVERY_MS, undefined, { ref: false });
    }
    this.looking = false;
  }
}
