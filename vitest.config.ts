import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineConfig } from "vitest/config";

const nowhere = join(tmpdir(), "agent-hands-tests-have-no-chrome");

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    globals: true,
    // A test that forgets to name its browser must fail, not reach the Chrome of whoever runs it.
    env: {
      AGENT_HANDS_KEEP_FRONT_APP: "0",
      AGENT_HANDS_BROWSER_TRANSPORT: "extension",
      AGENT_HANDS_BROWSER_BROKER_SOCKET: join(nowhere, "broker.sock"),
      AGENT_HANDS_BROWSER_CONTROLLER_DIR: join(nowhere, "controllers"),
    },
  },
});
