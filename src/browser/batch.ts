import { findJsonSafeCut, readStored, storeText } from "./artifacts.js";
import { sanitizeError } from "../kernel/sanitize.js";

const MAX_STEPS = 20;
const STEPS_BUDGET_BYTES = 36_000;
const CUT_NOTE_BYTES = 200;
const NAME = /^[a-z_][a-z0-9_]*$/i;
const PLACEHOLDER = /%\{([a-z_][a-z0-9_]*)\}/gi;
const NOT_IN_BATCH = new Set(["help", "workflows", "start", "stop", "tabs", "read_result", "discard_result"]);
const VALUE_FIELD: Record<string, string> = {
  evaluate: "value", text: "text", html: "html", links: "links", network: "network", downloads: "downloads", console: "console", raw: "raw", screenshot: "file", film: "file", script: "output",
};

export type Fields = Record<string, unknown>;
export type StepResult = Record<string, unknown> | string;
export type Perform = (action: string, fields: Fields) => Promise<StepResult>;
export interface Step { action: string; fields: Fields; as?: string; submits?: boolean }
export interface StepRun { action: string; result: StepResult; failed: boolean; step?: number }

const message = (error: unknown) => error instanceof Error ? error.message : String(error);
const ONE_NAME = /^%\{[a-z_][a-z0-9_]*\}$/i;
const SAMPLE: Record<string, unknown> = { integer: 1, number: 1, boolean: true };
const namesIn = (text: string) => [...text.matchAll(PLACEHOLDER)].map((match) => match[1]);

function namesUsed(fields: Fields): string[] {
  return Object.values(fields).flat().flatMap((value) => typeof value === "string" ? namesIn(value) : []);
}

export function prepareSteps(raw: unknown[], hasTab: boolean, check: (args: Fields) => { action: string; fields: Fields }, options: { max?: number; inputs?: string[]; types?: FieldTypes } = {}): Step[] {
  const { max = MAX_STEPS, inputs = [], types = {} } = options;
  if (raw.length === 0 || raw.length > max) throw new Error(`steps must hold 1 to ${max} actions (got ${raw.length}).`);
  const known = new Set<string>(inputs);
  return raw.map((item, index) => {
    const at = `Step ${index + 1}`;
    if (typeof item !== "object" || item === null || Array.isArray(item)) throw new Error(`${at} must be an object with an action.`);
    const { as, submits, ...args } = item as Fields;
    if (submits !== undefined && typeof submits !== "boolean") throw new Error(`${at}: submits must be true or false.`);
    if ("ref_id" in args || "browser" in args) throw new Error(`${at}: give ref_id or browser once for the whole batch, not in a step.`);
    if (NOT_IN_BATCH.has(args.action as string)) throw new Error(`${at}: ${args.action} works only as its own browser call.`);
    let step: Step;
    try {
      const later = Object.keys(args).filter((key) => types[key] in SAMPLE && ONE_NAME.test(String(args[key])));
      step = check({ ...args, ...Object.fromEntries(later.map((key) => [key, SAMPLE[types[key]]])) });
      for (const key of later) step.fields[key] = args[key];
      if (submits) step.submits = true;
    } catch (error) {
      throw new Error(`${at}: ${message(error)}`);
    }
    const opens = step.action === "open" && step.fields.url !== undefined;
    if (opens && (hasTab || index > 0)) throw new Error(`${at}: a batch stays in one tab, so only its first step can open a url, and only without ref_id. Use navigate.`);
    if (step.action === "script" && typeof step.fields.file !== "string") throw new Error(`${at}: script needs file, the path of the script.`);
    if (!hasTab && index === 0 && !opens && step.action !== "script") throw new Error(`${at}: start with open and a url, or give the ref_id of an open tab.`);
    if (step.fields.params !== undefined && namesIn(JSON.stringify(step.fields.params)).length > 0) throw new Error(`${at}: %{name} is not filled in inside params.`);
    const missing = namesUsed(step.fields).find((name) => !known.has(name));
    if (missing) throw new Error(`${at}: no earlier step has "as": "${missing}"${inputs.length > 0 ? `, and the inputs are ${inputs.join(", ")}` : ""}.`);
    if (as === undefined) return step;
    if (typeof as !== "string" || !NAME.test(as)) throw new Error(`${at}: as must be a name made of letters, digits and _.`);
    if (!Object.hasOwn(VALUE_FIELD, step.action)) throw new Error(`${at}: as works with ${Object.keys(VALUE_FIELD).join(", ")}.`);
    if (known.has(as)) throw new Error(`${at}: "${as}" is already the name of an earlier result${inputs.includes(as) ? " or an input" : ""}.`);
    known.add(as);
    return { ...step, as };
  });
}

// Only letters and digits stay bare, so a value cannot become code even where the
// expression already has quotes around its placeholder.
function asLiteral(value: string): string {
  return `"${value.replace(/[^a-z0-9]/gi, (char) => char.split("").map((unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`).join(""))}"`;
}

export type FieldTypes = Record<string, string>;

function typed(key: string, given: unknown, filled: unknown, type?: string): unknown {
  if (filled === given || typeof filled !== "string") return filled;
  if (type === "boolean") {
    if (filled !== "true" && filled !== "false") throw new Error(`${key} must be true or false, not ${JSON.stringify(filled)}.`);
    return filled === "true";
  }
  if (type !== "integer" && type !== "number") return filled;
  const number = Number(filled);
  if (!filled.trim() || !Number.isFinite(number) || (type === "integer" && !Number.isInteger(number))) throw new Error(`${key} must be ${type === "integer" ? "a whole number" : "a number"}, not ${JSON.stringify(filled)}.`);
  return number;
}

export function fillStep(fields: Fields, values: Map<string, string>, types: FieldTypes = {}): Fields {
  const missing = namesUsed(fields).find((name) => !values.has(name));
  if (missing) throw new Error(`The step that sets "${missing}" failed, so there is nothing to fill in.`);
  const fill = (key: string, value: unknown): unknown => {
    if (Array.isArray(value)) return value.map((item) => fill(key, item));
    if (typeof value !== "string") return value;
    return value.replace(PLACEHOLDER, (_, name: string) => key === "expression" ? asLiteral(values.get(name)!) : values.get(name)!);
  };
  return Object.fromEntries(Object.entries(fields).map(([key, value]) => [key, typed(key, value, fill(key, value), types[key])]));
}

export interface RunOptions {
  continueOnError: boolean;
  signal?: AbortSignal;
  opened?: StepResult;
  values?: Map<string, string>;
  types?: FieldTypes;
  from?: number;
  pauseBefore?: (step: Step, index: number) => boolean;
}

export async function runSteps(steps: Step[], perform: Perform, runs: StepRun[], options: RunOptions): Promise<number> {
  const { values = new Map<string, string>(), from = 0, types } = options;
  for (let index = from; index < steps.length; index++) {
    const step = steps[index];
    if (options.signal?.aborted || options.pauseBefore?.(step, index)) return index;
    try {
      const result = index === 0 && options.opened ? options.opened : await perform(step.action, fillStep(step.fields, values, types));
      if (step.as && typeof result !== "string") {
        const value = result[VALUE_FIELD[step.action]];
        if (typeof value !== "string") throw new Error(`There is no result to keep as "${step.as}": ${JSON.stringify(result)}`);
        values.set(step.as, typeof result.result_handle === "string" ? await readStored(result.result_handle) : value);
      }
      runs.push({ action: step.action, result: typeof result === "string" ? result : withoutRef(result), failed: false, step: index + 1 });
    } catch (error) {
      runs.push({ action: step.action, result: sanitizeError(message(error)), failed: true, step: index + 1 });
      if (!options.continueOnError) return index;
    }
  }
  return steps.length;
}

function withoutRef({ ref_id: _, ...rest }: Record<string, unknown>): Record<string, unknown> {
  return rest;
}

const asText = (result: StepResult) => typeof result === "string" ? result : JSON.stringify(result);

async function cutTo(bytes: number, { action, result }: StepRun): Promise<string> {
  const field = VALUE_FIELD[action];
  if (typeof result !== "string" && typeof result.result_handle === "string") {
    const inline = result[field] as string;
    const around = Buffer.byteLength(JSON.stringify({ ...result, [field]: "" })) + CUT_NOTE_BYTES;
    if (around <= bytes / 2) {
      const end = findJsonSafeCut(inline, bytes - around);
      return JSON.stringify({ ...result, [field]: inline.slice(0, end), omitted_chars: (result.omitted_chars as number) + inline.length - end, next_offset: end });
    }
  }
  const cut = await storeText(asText(result), bytes - CUT_NOTE_BYTES);
  return `${cut.inline}\n[cut; the rest: {"action":"read_result","handle":"${cut.handle}","offset":${cut.nextOffset}}]`;
}

function summary(steps: Step[], runs: StepRun[], outOfTime: boolean, begun: boolean): string {
  const done = `${runs.filter((run) => !run.failed).length} of ${steps.length} steps done`;
  const failed = runs.flatMap((run, index) => run.failed ? [`${index + 1} (${run.action})`] : []);
  const parts = [done];
  if (failed.length > 0) parts.push(`failed: step ${failed.join(", ")}`);
  const opening = !begun && steps[0].action === "open" && steps[0].fields.url !== undefined;
  if (outOfTime && opening) parts.push("out of time during step 1 (open), and a new tab may still be open");
  else if (outOfTime && !begun) parts.push("out of time waiting for other calls in this tab");
  else if (outOfTime && runs.length < steps.length) parts.push(`out of time during step ${runs.length + 1} (${steps[runs.length].action}), which may still finish`);
  const rest = steps.length - runs.length - (outOfTime && (begun || opening) ? 1 : 0);
  if (rest > 0) parts.push(`${rest} not run`);
  return parts.join("; ");
}

function shareOf(sizes: number[], budget: number): number {
  let left = budget;
  const sorted = [...sizes].sort((a, b) => a - b);
  for (const [index, size] of sorted.entries()) {
    const share = Math.floor(left / (sorted.length - index));
    if (size > share) return share;
    left -= size;
  }
  return Infinity;
}

export async function renderSteps(refId: string | undefined, steps: Step[], runs: StepRun[], outOfTime: boolean, begun: boolean): Promise<string> {
  return renderRuns([...(refId ? [`ref_id: ${refId}`] : []), `result: ${summary(steps, runs, outOfTime, begun)}`], runs);
}

export async function renderRuns(head: string[], runs: StepRun[], budget = STEPS_BUDGET_BYTES): Promise<string> {
  const sizes = runs.map(({ result }) => Buffer.byteLength(asText(result)));
  const share = shareOf(sizes, budget);
  const parts = await Promise.all(runs.map(async (run, index) =>
    `--- step ${run.step ?? index + 1}: ${run.action}${run.failed ? " FAILED" : ""}\n${sizes[index] <= share ? asText(run.result) : await cutTo(share, run)}`));
  return [...head, ...parts].join("\n");
}
