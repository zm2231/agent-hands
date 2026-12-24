import { describe, expect, it, vi } from "vitest";
import { selectChannel } from "../src/browser/surface.js";
import type { Channel } from "../src/browser/cdp/extension.js";

const channel = (): Channel => ({ send() {}, listen() {}, async close() {} });
const tcpChannel = channel();
const extensionChannel = channel();

function deps(hasManifest: boolean, connectExtension: (timeoutMs: number) => Promise<Channel>) {
  let tcpCalls = 0;
  return {
    hasManifest: async () => hasManifest,
    connectExtension,
    connectTcp: async () => {
      tcpCalls += 1;
      return tcpChannel;
    },
    tcpCalls: () => tcpCalls,
  };
}

describe("browser transport selection", () => {
  it("uses TCP without creating an extension connection when no manifest exists", async () => {
    let extensionCalls = 0;
    const d = deps(false, async () => {
      extensionCalls += 1;
      return extensionChannel;
    });

    const selected = await selectChannel(undefined, d);

    expect(selected).toBe(tcpChannel);
    expect(extensionCalls).toBe(0);
    expect(d.tcpCalls()).toBe(1);
  });

  it("uses the extension when a manifest exists and it connects during the auto probe", async () => {
    let timeout = 0;
    const d = deps(true, async (value) => {
      timeout = value;
      return extensionChannel;
    });

    const selected = await selectChannel(undefined, d);

    expect(selected).toBe(extensionChannel);
    expect(timeout).toBe(3000);
    expect(d.tcpCalls()).toBe(0);
  });

  it("selects the extension after a pending maximum-backoff reconnect", async () => {
    vi.useFakeTimers();
    const d = deps(true, (timeout) => new Promise((resolve, reject) => {
      const timer = setTimeout(() => resolve(extensionChannel), 2000);
      setTimeout(() => {
        clearTimeout(timer);
        reject(new Error("auto probe expired"));
      }, timeout);
    }));

    const selected = selectChannel(undefined, d);
    await vi.advanceTimersByTimeAsync(2000);

    await expect(selected).resolves.toBe(extensionChannel);
    expect(d.tcpCalls()).toBe(0);
    vi.useRealTimers();
  });

  it("falls back to TCP after an auto extension probe fails", async () => {
    const d = deps(true, async () => {
      throw new Error("extension unavailable");
    });

    const selected = await selectChannel(undefined, d);

    expect(selected).toBe(tcpChannel);
    expect(d.tcpCalls()).toBe(1);
  });

  it("reports both failures when the auto extension probe and the TCP fallback fail", async () => {
    const d = deps(true, async () => {
      throw new Error("extension unavailable");
    });
    d.connectTcp = async () => {
      throw new Error("no debugging port");
    };

    await expect(selectChannel(undefined, d)).rejects.toThrow(/extension unavailable.*no debugging port/);
  });

  it("does not fall back from a forced extension connection", async () => {
    let timeout = 0;
    const d = deps(false, async (value) => {
      timeout = value;
      throw new Error("extension unavailable");
    });

    await expect(selectChannel("extension", d)).rejects.toThrow("extension unavailable");
    expect(timeout).toBe(60000);
    expect(d.tcpCalls()).toBe(0);
  });

  it("uses forced TCP without checking the extension", async () => {
    let extensionCalls = 0;
    const d = deps(true, async () => {
      extensionCalls += 1;
      return extensionChannel;
    });

    const selected = await selectChannel("tcp", d);

    expect(selected).toBe(tcpChannel);
    expect(extensionCalls).toBe(0);
    expect(d.tcpCalls()).toBe(1);
  });
});
