// TabBridge: per-tab CDP session with element refs and serialized operations.

import type { CDPClient } from "./cdp/types.js";
import { ElementRefs, type IdCounter } from "./element-refs.js";
import { PageHistory } from "./page-history.js";

const TAB_IDLE_MS = 20 * 60 * 1000; // 20 minutes

export class TabBridge {
  readonly targetId: string;
  readonly sessionId: string;
  readonly cdp: CDPClient;
  readonly elementRefs: ElementRefs;
  readonly history = new PageHistory();

  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;
  private tailPromise: Promise<unknown> = Promise.resolve();
  private onClose?: () => void;
  private cleanups: Array<() => void> = [];

  constructor(
    targetId: string,
    sessionId: string,
    cdp: CDPClient,
    onClose?: () => void,
    ids?: IdCounter
  ) {
    this.elementRefs = new ElementRefs(ids);
    this.targetId = targetId;
    this.sessionId = sessionId;
    this.cdp = cdp;
    this.onClose = onClose;
    this.resetIdle();
  }

  /** Register a cleanup function to run on close (e.g. listener removal). */
  addCleanup(fn: () => void): void {
    this.cleanups.push(fn);
  }

  get isClosed(): boolean {
    return this.closed;
  }

  resetIdle(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => this.close(), TAB_IDLE_MS);
  }

  /** Serialize operations on this tab. */
  enqueue<T>(fn: () => Promise<T>): Promise<T> {
    this.resetIdle();
    const p = this.tailPromise.then(fn, fn);
    this.tailPromise = p.catch(() => {});
    return p;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.elementRefs.clear();
    // Run all registered cleanups (e.g. CDP listener removal).
    for (const fn of this.cleanups) {
      try { fn(); } catch { /* best effort */ }
    }
    this.cleanups.length = 0;
    try {
      this.cdp.send("Target.detachFromTarget", { sessionId: this.sessionId }).catch(() => {});
    } catch {
      // Already closed.
    }
    this.onClose?.();
  }
}
