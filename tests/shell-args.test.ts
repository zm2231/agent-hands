import { describe, expect, it } from "vitest";
import { parseArgs } from "../src/shell/args.js";
import { COMMANDS, helpFor } from "../src/shell/help.js";

const parse = (line: string[], env = {}) => parseArgs(line, env, "/work") as any;

describe("z-agent-browser's arguments", () => {
  it.each([
    [["--session", "qa", "open", "localhost:3000"], { session: "qa", command: { name: "open", url: "http://localhost:3000" } }],
    [["open", "example.com", "--session", "qa", "--json"], { session: "qa", json: true, command: { url: "https://example.com" } }],
    [["click", "@e5"], { session: "default", command: { name: "click", target: { ref: "e5" } } }],
    [["click", "#buy"], { command: { target: { selector: "#buy" } } }],
    [["fill", "@e2", "--dashes kept"], { command: { name: "fill", text: "--dashes kept" } }],
    [["fill", "@e2", "--dashes"], { command: { text: "--dashes" } }],
    [["fill", "@e2", "--", "--json", "kept"], { json: false, command: { text: "--json kept" } }],
    [["type", "@e2", "-5"], { command: { text: "-5" } }],
    [["screenshot", "@e5"], { command: { target: { ref: "e5" } } }],
    [["snapshot", "-i", "-c", "-d", "3"], { command: { interactive: true, compact: true, depth: 3 } }],
    [["wait", "500"], { command: { name: "wait", ms: 500 } }],
    [["wait", "--load", "networkidle"], { command: { load: "networkidle" } }],
    [["screenshot", "shot.png", "--full"], { command: { path: "/work/shot.png", full: true } }],
    [["set", "viewport", "390", "844"], { command: { name: "set viewport", width: 390, height: 844 } }],
    [["eval", "a", "+", "b"], { command: { name: "eval", script: "a + b" } }],
    [["find", "role", "button", "--name", "Save"], { command: { name: "find", by: "role", value: "button", action: "click", accessibleName: "Save" } }],
    [["tab", "2"], { command: { name: "tab switch", index: 2 } }],
    [["run", "sign-in", "--email", "a@b.c", "--first-name=Al", "--input", "until=x=y", "--until", "3", "--allow-submits"], { command: { name: "run", workflow: "sign-in", inputs: { email: "a@b.c", first_name: "Al", until: "x=y" }, until: "3", allowSubmits: true } }],
    [["run", "--from", "5", "--session", "qa"], { session: "qa", command: { name: "run", from: 5 } }],
    [["run", "sizes", "--cases", "sizes.json"], { command: { cases: "/work/sizes.json" } }],
  ])("reads %j", (line, expected) => {
    expect(parse(line)).toMatchObject({ kind: "run", ...expected });
  });

  it("takes the session from the environment", () => {
    expect(parse(["snapshot"], { AGENT_BROWSER_SESSION: "ci" }).session).toBe("ci");
  });

  it.each([
    [["--cdp", "9222", "open", "x.com"], "agent-hands browser tool"],
    [["--profile", "/p", "open", "x.com"], "--persist"],
    [["record", "start"], "npx agent-browser"],
    [["viewport", "1", "2"], "set viewport"],
    [["snapshot", "--wide"], "does not support --wide"],
    [["click"], "Usage: z-agent-browser click"],
    [["set", "media", "purple"], "Usage: z-agent-browser set media"],
    [["set", "media", "dark", "light"], "Usage: z-agent-browser set media"],
    [["storage", "local", "get", "a", "b"], "Usage: z-agent-browser storage local"],
    [["--headers", "{}", "status"], "--headers goes with open"],
    [["get", "title", "--full"], "--full goes with screenshot"],
    [["close", "--all=oops"], "--all takes no value"],
    [["fill", "#x", "--force", "tea"], "--force is not an option of fill"],
    [["fill", "--force", "#x", "tea"], "does not support --force"],
    [["wait", "#x", "--timeout", "60000"], "at most 30000 ms"],
    [["--debug", "status"], "does not support --debug"],
    [["wait", "500", "--timeout", "9"], "Usage: z-agent-browser wait"],
    [["cookies", "set", "a", "b", "--path", "/x"], "Name the cookie's site"],
    [["--session", "../x", "status"], "cannot be a session name"],
    [["run", "--email", "a"], "Name the workflow"],
    [["run", "a", "b"], "b has no name"],
    [["run", "a", "--continue"], "without a workflow"],
    [["run", "--allow-submits"], "Add --continue"],
  ])("refuses %j and says what to do", (line, reason) => {
    expect(() => parse(line)).toThrow(reason);
  });

  it("documents every command", () => {
    const all = helpFor();
    for (const [name, { usage }] of Object.entries(COMMANDS)) {
      expect(helpFor(name)).toContain(`z-agent-browser ${usage}`);
      if (name !== "tab list" && name !== "cookies") expect(all).toContain(usage);
    }
  });
});
