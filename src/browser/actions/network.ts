// network action.

import type { CDPClient } from "../cdp/types.js";

export const NETWORK_EXPRESSION = `JSON.stringify(performance.getEntriesByType("resource").map(e=>({name:e.name.slice(0,120),type:e.initiatorType,duration:Math.round(e.duration),size:e.transferSize})))`;

export function formatNetwork(json: string): string {
  return JSON.parse(json).map((e: any) =>
    `${String(e.duration).padStart(6)}ms  ${String(e.size).padStart(8)}B  ${e.type.padEnd(10)}  ${e.name}`
  ).join("\n");
}

export async function networkAction(
  cdp: CDPClient,
  sessionId: string
): Promise<string> {
  const r = await cdp.send("Runtime.evaluate", {
    expression: NETWORK_EXPRESSION,
    returnByValue: true,
  }, sessionId);

  return formatNetwork((r.result as any)?.value ?? "[]");
}
