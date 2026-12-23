import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { expect } from "vitest";

export async function connectBrowser(home: string, env: Record<string, string> = {}) {
  const client = new Client({ name: "test", version: "1" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["dist/index.js"],
    env: { ...process.env as Record<string, string>, AGENT_HANDS_SURFACES: "browser", AGENT_HANDS_BROWSER_TRANSPORT: "tcp", CDP_PORT: "1", HOME: home, XDG_CONFIG_HOME: home, ...env },
  });
  await client.connect(transport);
  const expecting = (name: string, failed: boolean) => async (args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args }) as { isError?: boolean; content: Array<{ text: string }> };
    const { text } = result.content[0];
    expect(result.isError === true, text).toBe(failed);
    return text;
  };
  return {
    ok: expecting("browser", false),
    fail: expecting("browser", true),
    batch: expecting("browser_batch", false),
    failBatch: expecting("browser_batch", true),
    raw: client,
    pid: transport.pid!,
    close: () => client.close(),
  };
}
