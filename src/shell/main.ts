#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { listWorkflows, loadWorkflow } from "../browser/workflow-file.js";
import { runningVersion } from "../version.js";
import { parseArgs, UsageError, type Command } from "./args.js";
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
  if (command.name === "workflows") return { data: { ...listWorkflows() }, notes: [] };
  if (command.name === "run") command = withFiles(command);
  return request({ session, launch, command });
}

function withFiles(command: Command): Command {
  const { workflow, cases } = command as { workflow?: string; cases?: string };
  const loaded = workflow === undefined ? undefined : loadWorkflow(workflow);
  if (command.args !== undefined && !loaded?.script) throw new Error("Only a script takes arguments after --. Give a workflow its inputs as --<input> <value>.");
  return {
    ...command,
    ...(loaded ? { workflow: loaded.file, cwd: process.cwd(), ...(loaded.steps.some(({ action }) => action === "script") ? { env: process.env } : {}) } : {}),
    ...(cases !== undefined ? { cases: casesIn(cases) } : {}),
  };
}

function casesIn(path: string): unknown[] {
  const cases: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (!Array.isArray(cases)) throw new Error(`${path} must hold a list of inputs, such as [{"width":390},{"width":1280}].`);
  return cases;
}

try {
  const parsed = parseArgs(process.argv.slice(2), process.env, process.cwd());
  if (parsed.kind === "help") console.log(helpFor(parsed.topic));
  else if (parsed.kind === "version") console.log(`z-agent-browser ${runningVersion()}`);
  else {
    const reply = await run(parsed);
    if ("error" in reply) throw new Error(reply.error);
    for (const note of reply.notes) console.error(note);
    console.log(parsed.json ? JSON.stringify({ success: reply.data.ok !== false, data: reply.data }) : print(parsed.command, reply.data, parsed.session));
    if (reply.data.ok === false) process.exitCode = 1;
  }
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  if (wantsJson) console.log(JSON.stringify({ success: false, error: message }));
  else console.error(`✗ ${message}`);
  process.exitCode = error instanceof UsageError ? 2 : 1;
}
