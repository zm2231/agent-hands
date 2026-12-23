// Element resolution: id -> backendDOMNodeId -> live JS object.

import type { CDPClient } from "../cdp/types.js";
import type { ElementRefs } from "../element-refs.js";

export async function resolveElement(
  cdp: CDPClient,
  sessionId: string,
  elementRefs: ElementRefs,
  id: number
): Promise<{ objectId: string; backendNodeId: number }> {
  const backendNodeId = await elementRefs.node(cdp, sessionId, id);

  const result = await cdp.send("DOM.resolveNode", { backendNodeId }, sessionId);
  const objectId = (result.object as any)?.objectId;
  if (!objectId) {
    throw new Error("Element is no longer available; run open again.");
  }
  return { objectId, backendNodeId };
}

export async function releaseObject(
  cdp: CDPClient,
  sessionId: string,
  objectId: string
): Promise<void> {
  try {
    await cdp.send("Runtime.releaseObject", { objectId }, sessionId);
  } catch {
    // Best effort.
  }
}
