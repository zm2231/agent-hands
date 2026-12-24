import { execFile } from "node:child_process";
import { setTimeout as pause } from "node:timers/promises";
import { promisify } from "node:util";
import { getFrontmostBundleId } from "../../desktop/os/identity.js";

const BROWSERS = /^(com\.google\.Chrome|org\.chromium\.|com\.brave\.Browser|com\.microsoft\.edgemac|com\.vivaldi\.|com\.operasoftware\.|company\.thebrowser\.)/;
const LOOK_EVERY_MS = 200;
const LOOK_FOR_MS = 3_000;
const RAISED_WITHIN_MS = 500;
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

  constructor(private readonly os: Mac | null = process.platform === "darwin" ? mac : null) {}

  watch(): void {
    this.lookUntil = Date.now() + LOOK_FOR_MS;
    if (this.os && !this.looking) void this.look(this.os);
  }

  stop(): void {
    this.lookUntil = 0;
  }

  async restore(): Promise<void> {
    const { os, app } = this;
    if (!os || !app || BROWSERS.test(app) || this.restoring) return;
    this.restoring = true;
    try {
      for (const end = Date.now() + RAISED_WITHIN_MS; Date.now() < end; await pause(CHECK_EVERY_MS, undefined, { ref: false })) {
        const front = await os.front().catch(() => null);
        if (front && BROWSERS.test(front)) return await os.activate(app).catch(() => {});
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
