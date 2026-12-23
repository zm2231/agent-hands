import type { CDPClient } from "../cdp/types.js";

const NAVIGATION_TIMEOUT_MS = 30_000;

export async function navigateAction(
  cdp: CDPClient,
  sessionId: string,
  args: Record<string, unknown>,
  signal?: AbortSignal
): Promise<string> {
  const url = args.url as string;
  if (!/^https?:\/\//i.test(url)) {
    throw new Error("navigate requires an http or https URL.");
  }

  await cdp.send("Page.enable", {}, sessionId);

  let stopWaiting = () => {};
  const loaded = new Promise<void>((resolve) => {
    const handler = (_params: Record<string, unknown>, eventSessionId?: string) => {
      if (eventSessionId === sessionId) stopWaiting();
    };
    const timer = setTimeout(() => stopWaiting(), NAVIGATION_TIMEOUT_MS);
    stopWaiting = () => {
      cdp.off("Page.loadEventFired", handler);
      clearTimeout(timer);
      resolve();
    };
    cdp.on("Page.loadEventFired", handler);
  });

  try {
    const result = await cdp.send("Page.navigate", { url }, sessionId);
    if (result.errorText) throw new Error(String(result.errorText));
    if (result.loaderId) await loaded;
  } finally {
    stopWaiting();
  }

  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (signal?.aborted) throw new Error("Request aborted.");
    const r = await cdp.send("Runtime.evaluate", {
      expression: "document.readyState",
      returnByValue: true,
    }, sessionId);
    if ((r.result as any)?.value === "complete") break;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }

  return `Navigated to ${url}`;
}
