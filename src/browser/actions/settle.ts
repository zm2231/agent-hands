import type { CDPClient } from "../cdp/types.js";

const QUIET_MS = 100;
const SETTLE_MS = 2_000;
const ATTEMPT_MS = 1_000;

const quiet = (maxMs: number) => `new Promise((resolve) => {
  const done = (value) => { observer.disconnect(); clearTimeout(timer); clearTimeout(limit); resolve(value); };
  const observer = new MutationObserver(() => { clearTimeout(timer); timer = setTimeout(done, ${QUIET_MS}, true); });
  let timer = setTimeout(done, ${QUIET_MS}, true);
  const limit = setTimeout(done, ${maxMs}, false);
  observer.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
}).then((still) => still && document.readyState === "complete")`;

export async function settle(cdp: CDPClient, sessionId: string, signal?: AbortSignal): Promise<boolean> {
  const deadline = Date.now() + SETTLE_MS;
  while (Date.now() < deadline && !signal?.aborted) {
    const left = Math.min(deadline - Date.now(), ATTEMPT_MS);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const still = await Promise.race([
      // A page that navigates may drop the script without an answer, so no attempt gets the whole time.
      cdp.send("Runtime.evaluate", { expression: quiet(left), awaitPromise: true, returnByValue: true }, sessionId)
        .then((answer) => (answer.result as { value?: unknown } | undefined)?.value === true, () => false),
      new Promise<boolean>((resolve) => { timer = setTimeout(resolve, left + 100, false); }),
    ]);
    clearTimeout(timer);
    if (still) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return false;
}
