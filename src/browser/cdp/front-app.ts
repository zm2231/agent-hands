import { execFile } from "node:child_process";
import { setTimeout as pause } from "node:timers/promises";
import { promisify } from "node:util";
import { getFrontmostBundleId } from "../../desktop/os/identity.js";

const BROWSERS = /^(com\.google\.Chrome|org\.chromium\.|com\.brave\.Browser|com\.microsoft\.edgemac|com\.vivaldi\.|com\.operasoftware\.|company\.thebrowser\.)/;
const LOOK_EVERY_MS = 100;
const LOOK_FOR_MS = 3_000;
const RAISE_CHECKS = 3;
const CHECK_EVERY_MS = 40;

export interface Mac {
  front(): Promise<string | null>;
  activate(bundleId: string): Promise<void>;
}

const mac: Mac = {
  front: getFrontmostBundleId,
  activate: async (bundleId) => { await promisify(execFile)("/usr/bin/open", ["-b", bundleId]); },
};

/** Chrome raises its window whenever a page opens a tab, and an extension can't prevent it. */
export class FrontApp {
  private app: string | null = null;
  private lookUntil = 0;
  private looking = false;
  private restoring = false;

  constructor(private readonly os: Mac | null = process.platform === "darwin" && process.env.AGENT_HANDS_KEEP_FRONT_APP !== "0" ? mac : null) {}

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
      for (let check = 0; check < RAISE_CHECKS && Date.now() < this.lookUntil; check++) {
        const { app } = this;
        if (!app || BROWSERS.test(app)) return;
        const front = await os.front().catch(() => null);
        if (Date.now() >= this.lookUntil) return;
        if (front && BROWSERS.test(front)) return await os.activate(app).catch(() => {});
        if (front) this.app = front;
        await pause(CHECK_EVERY_MS, undefined, { ref: false });
      }
    } finally {
      this.restoring = false;
    }
  }

  private async look(os: Mac): Promise<void> {
    this.looking = true;
    while (Date.now() < this.lookUntil) {
      const app = await os.front().catch(() => null);
      if (!this.restoring) this.app = app;
      await pause(LOOK_EVERY_MS, undefined, { ref: false });
    }
    this.looking = false;
    this.app = null;
  }
}
