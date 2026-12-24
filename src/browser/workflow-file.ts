import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { Fields } from "./batch.js";

const FOLDER = join(".agent-hands", "workflows");
const NAME = /^[a-z0-9][\w-]{0,79}$/i;
const INPUT = /^[a-z_][a-z0-9_]*$/i;
const PAGE_REF = /^(?:f\d+)?e\d+$/;
const SCRIPT = /\.([cm]?[jt]s|py)$/i;
const KEYS = new Set(["name", "description", "inputs", "steps"]);
const SUBMITS = /\b(buy|pay|purchase|order|checkout|send|submit|post|publish|delete|remove|transfer|confirm)\b/i;

export interface Input { name: string; secret?: boolean; default?: string }
export interface Workflow { name: string; description?: string; inputs: Input[]; steps: Fields[]; file?: string; script?: boolean }

function folderFrom(cwd: string): string {
  for (let at = resolve(cwd); ; at = dirname(at)) {
    if (existsSync(join(at, FOLDER))) return join(at, FOLDER);
    if (existsSync(join(at, ".git")) || dirname(at) === at) return join(resolve(cwd), FOLDER);
  }
}

export function parseWorkflow(value: unknown, where: string): Workflow {
  const wrong = (why: string) => new Error(`${where}: ${why}`);
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw wrong("a workflow is an object with name and steps.");
  const { name, description, inputs = [], steps } = value as Fields;
  const extra = Object.keys(value).filter((key) => !KEYS.has(key));
  if (extra.length > 0) throw wrong(`unknown ${extra.join(", ")}. A workflow has ${[...KEYS].join(", ")}.`);
  if (typeof name !== "string" || !NAME.test(name)) throw wrong("name must be letters, digits, _ and -.");
  if (description !== undefined && typeof description !== "string") throw wrong("description must be a string.");
  if (!Array.isArray(steps) || steps.length === 0) throw wrong("steps must be a list of browser actions.");
  if (!Array.isArray(inputs)) throw wrong('inputs must be a list, such as ["email", {"name":"password","secret":true}].');
  const known = inputs.map((input: unknown): Input => {
    const given = (typeof input === "string" ? { name: input } : input) as Input;
    if (typeof given !== "object" || given === null || typeof given.name !== "string" || !INPUT.test(given.name)) throw wrong("each input is a name made of letters, digits and _, or an object with that name.");
    if (given.default !== undefined && typeof given.default !== "string") throw wrong(`the default of ${given.name} must be a string.`);
    if (given.secret && given.default !== undefined) throw wrong(`${given.name} is secret, so it cannot have a default in the file.`);
    return given;
  });
  return { name, description, inputs: known, steps: steps as Fields[] };
}

export function loadWorkflow(name: string, cwd = process.cwd()): Workflow {
  if (SCRIPT.test(name)) {
    const file = resolve(cwd, name);
    if (!existsSync(file)) throw new Error(`There is no script at ${file}.`);
    return { name: basename(file), inputs: [], steps: [{ action: "script", file, submits: false }], file, script: true };
  }
  const isFile = name.endsWith(".json");
  if (!isFile && !NAME.test(name)) throw new Error("workflow is a saved name, or the path of a .json file or a script.");
  const file = isFile ? resolve(cwd, name) : join(folderFrom(cwd), `${name}.json`);
  if (!existsSync(file)) {
    const names = isFile ? [] : listWorkflows(cwd).workflows.map((known) => known.name);
    throw new Error(`There is no workflow at ${file}.${names.length > 0 ? ` Saved here: ${names.join(", ")}.` : ""}${isFile || isAbsolute(name) ? "" : " For another folder, give the path of the file."}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    throw new Error(`${file} is not valid JSON: ${(error as Error).message}`);
  }
  return { ...parseWorkflow(parsed, file), file };
}

export function listWorkflows(cwd = process.cwd()): { folder: string; workflows: Array<{ name: string; description?: string; inputs?: string[]; steps?: number; problem?: string }> } {
  const folder = folderFrom(cwd);
  const files = existsSync(folder) ? readdirSync(folder).filter((file) => file.endsWith(".json")).sort() : [];
  return {
    folder,
    workflows: files.map((file) => {
      const name = file.slice(0, -5);
      try {
        const { description, inputs, steps } = parseWorkflow(JSON.parse(readFileSync(join(folder, file), "utf8")), file);
        return { name, ...(description ? { description } : {}), inputs: inputs.map((input) => `${input.name}${input.secret ? " (secret)" : input.default === undefined ? "" : ` (default ${JSON.stringify(input.default)})`}`), steps: steps.length };
      } catch (error) {
        return { name, problem: (error as Error).message };
      }
    }),
  };
}

export function checkSavable(name: string, steps: Fields[], cwd = process.cwd()): string {
  if (!NAME.test(name)) throw new Error("save_as is a name made of letters, digits, _ and -.");
  const file = join(folderFrom(cwd), `${name}.json`);
  if (existsSync(file)) throw new Error(`${file} already exists. Edit that file, or save under another name.`);
  const byRef = steps.findIndex((step) => typeof step === "object" && step !== null && (step.ref !== undefined || PAGE_REF.test(String(step.target))));
  if (byRef >= 0) throw new Error(`Step ${byRef + 1} uses a page ref, which will not exist in the next run. Name the element by role and name, label, test_id or selector.`);
  return file;
}

const PATH_FIELD: Record<string, string> = { script: "file", screenshot: "compare" };

export function withPaths<T extends Record<string, unknown>>(step: T, change: (path: string) => string): T {
  const field = PATH_FIELD[String(step.action)];
  const path = step[field];
  return typeof path === "string" && !path.startsWith("%{") ? { ...step, [field]: change(path) } : step;
}

export function saveWorkflow(file: string, { name, description, inputs, steps }: Workflow): void {
  mkdirSync(dirname(file), { recursive: true });
  const short = inputs.map((input) => input.secret || input.default !== undefined ? input : input.name);
  const kept = steps.map((step) => withPaths(step, (path) => relative(dirname(file), resolve(path))));
  const lines = kept.map((step) => `    ${JSON.stringify(step)}`).join(",\n");
  const head = JSON.stringify({ name, ...(description ? { description } : {}), ...(short.length > 0 ? { inputs: short } : {}) }, null, 2).slice(0, -2);
  writeFileSync(file, `${head},\n  "steps": [\n${lines}\n  ]\n}\n`, { flag: "wx" });
}

export function likelySubmits(steps: Fields[]): number[] {
  return steps.flatMap((step, index) => (step.action === "click" || step.action === "press_key") && !step.submits && SUBMITS.test(`${step.name ?? ""} ${step.selector ?? ""} ${step.label ?? ""} ${step.test_id ?? ""}`) ? [index + 1] : []);
}
