#!/usr/bin/env node
import { runningVersion } from "../version.js";
import { parseArgs, UsageError } from "./args.js";
import type { Request } from "./channel.js";
import { request, type Answer } from "./client.js";
import { helpFor } from "./help.js";
import { print } from "./print.js";

for (const stream of [process.stdout, process.stderr]) stream.on("error", () => process.exit());

const wantsJson = process.argv.includes("--json");

async function run({ session, launch, command }: Request): Promise<Answer> {
  if (command.name === "session") return { data: { session }, notes: [] };
  if (command.name === "install") return { data: { installed: true }, notes: [] };
  if (command.name === "wait" && command.ms !== undefined) {
    await new Promise((resolve) => setTimeout(resolve, Number(command.ms)));
    return { data: { waited: true }, notes: [] };
  }
  return request({ session, launch, command });
}

try {
  const parsed = parseArgs(process.argv.slice(2), process.env, process.cwd());
  if (parsed.kind === "help") console.log(helpFor(parsed.topic));
  else if (parsed.kind === "version") console.log(`z-agent-browser ${runningVersion()}`);
  else {
    const reply = await run(parsed);
    if ("error" in reply) throw new Error(reply.error);
    for (const note of reply.notes) console.error(note);
    console.log(parsed.json ? JSON.stringify({ success: true, data: reply.data }) : print(parsed.command, reply.data, parsed.session));
  }
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  if (wantsJson) console.log(JSON.stringify({ success: false, error: message }));
  else console.error(`✗ ${message}`);
  process.exitCode = error instanceof UsageError ? 2 : 1;
}
