import { randomBytes } from "node:crypto";
import { basename, dirname, resolve } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { discardResult, readStored, storedResult } from "./artifacts.js";
import { fillStep, prepareSteps, renderRuns, runSteps, type Fields, type FieldTypes, type Perform, type Step, type StepResult, type StepRun } from "./batch.js";
import { describeElement } from "./naming.js";
import { likelySubmits, loadWorkflow, saveWorkflow, type Workflow } from "./workflow-file.js";
import { sanitizeError } from "../kernel/sanitize.js";

const MAX_STEPS = 200;
const MAX_CASES = 50;
const KEPT_RUNS = 30;
const ANSWER_MS = 90_000;
const STORED = ["text", "links", "console", "value", "html", "network", "raw", "output"];
const CHECK_MS = 1_000;
const CHECK_LIMIT_MS = 500;
const SAME_HERE_MS = 10_000;
const ANSWER_IN_MS = 60 * 60_000;
const LOST_CHECKS = 5;
const PAGE_AFTER_FAILURE = { response_length: "short" };

type Work = (refId: string, perform: Perform, opened?: StepResult) => Promise<void>;
export interface Words { ask(id: string): string; goOn(id: string): string; allow: string; from(step: number): string; tab(refId: string): string | undefined; openTab(refId: string): string; caseOf: string; gone: string }
export interface Answer { id: string; state: State; ok: boolean; text: string }
export interface TabHost {
  checkerFor(refId: string | undefined, browser: string | undefined): (args: Fields) => { action: string; fields: Fields };
  hold(at: { refId?: string; browser?: string; url?: string; ownTab?: boolean }, work: Work, signal: AbortSignal): Promise<void>;
  close(refId: string): Promise<unknown>;
  tellUser?(refId: string, need: string): Promise<UserHelp>;
}
export interface UserHelp { told: boolean; link?: string; finishedElsewhere?(condition: Fields): Promise<boolean>; clear(): void }
export interface Start { workflow: Workflow; given: Record<string, unknown>; refId?: string; browser?: string; until?: string; allowSubmits: boolean; saveTo?: string; ownTab?: boolean; args?: string[]; cwd?: string; env?: Record<string, string> }
type State = "running" | "waiting" | "paused" | "failed" | "done";

const TOOL_WORDS: Words = {
  ask: (id) => `Ask again with "run":"${id}"`,
  goOn: (id) => `"run":"${id}","continue":true`,
  allow: "allow_submits true",
  from: (step) => `from ${step}`,
  tab: (refId) => `ref_id: ${refId}`,
  openTab: (refId) => `Its tab is open: ${refId}`,
  caseOf: "Continue one case by its own run id.",
  gone: `Runs are kept until agent-hands restarts, the last ${KEPT_RUNS} of them.`,
};

const message = (error: unknown) => error instanceof Error ? error.message : String(error);
const codeOf = (error: unknown): unknown => error instanceof Error ? (error as { code?: unknown }).code ?? codeOf(error.cause) : undefined;
const newId = () => `run-${randomBytes(3).toString("hex")}`;
const isOpening = (step: Fields) => step.action === "open" && step.url !== undefined;

function valuesFor(workflow: Workflow, given: Record<string, unknown>): Map<string, string> {
  const names = workflow.inputs.map((input) => input.name);
  const unknown = Object.keys(given).filter((name) => !names.includes(name));
  if (unknown.length > 0) throw new Error(`${workflow.name} has no input ${unknown.join(", ")}. ${names.length > 0 ? `Its inputs are ${names.join(", ")}.` : "It takes none."}`);
  const values = new Map<string, string>();
  const missing: string[] = [];
  for (const { name, default: usual } of workflow.inputs) {
    const value = given[name] ?? usual;
    if (value === undefined) missing.push(name);
    else if (typeof value === "object") throw new Error(`Input ${name} must be text, a number, true or false.`);
    else values.set(name, String(value));
  }
  if (missing.length > 0) throw new Error(`${workflow.name} needs ${missing.join(", ")} in inputs.`);
  return values;
}

function lineOf(until: string): number {
  if (!/^[1-9]\d*$/.test(until)) throw new Error("For a script, until is the number of a line to stop before.");
  return Number(until);
}

export function triedIn(steps: Step[], before: Step[], tried: Set<number>): { tried: Set<number>; unsure: boolean } {
  const last = Math.max(-1, ...tried);
  const same = (a: Step, b?: Step) => b !== undefined && isDeepStrictEqual({ ...a, submits: undefined }, { ...b, submits: undefined });
  if (before.slice(0, last + 1).every((step, index) => same(step, steps[index]))) return { tried, unsure: false };
  let after = 0;
  while (after < before.length - 1 - last && same(before[before.length - 1 - after], steps[steps.length - 1 - after])) after++;
  return { tried: new Set(Array.from({ length: steps.length - after }, (_, index) => index)), unsure: true };
}

class Run {
  readonly id = newId();
  state: State = "running";
  refId?: string;
  finished: Promise<void> = Promise.resolve();
  nextAsk!: Promise<void>;
  private askUser = () => {};
  private need?: { text: string; told: boolean; link?: string; until: number };
  private steps: Step[];
  private readonly values: Map<string, string>;
  private readonly secrets: string[];
  private next = 0;
  private current = -1;
  private tried = new Set<number>();
  private why = "";
  private asked = false;
  private unread: StepRun[] = [];
  private stopper = new AbortController();
  private readonly named = new Set<string>();

  constructor(private readonly host: TabHost, private readonly types: FieldTypes, private start: Start, private readonly words: Words) {
    this.values = valuesFor(start.workflow, start.given);
    this.secrets = start.workflow.inputs.flatMap(({ name, secret }) => secret && this.values.get(name) ? [name] : []);
    this.steps = this.prepare(start.workflow);
    this.untilIndex();
    this.refId = start.refId;
    this.go();
  }

  private prepare(workflow: Workflow, { refId, browser, args, cwd, env, until } = this.start): Step[] {
    const from = workflow.file ? dirname(workflow.file) : cwd ?? process.cwd();
    const written = workflow.steps.map((step) => step?.action !== "script" ? step : {
      ...step,
      ...(typeof step.file === "string" ? { file: resolve(from, step.file) } : {}),
      submits: step.submits ?? workflow.file !== undefined,
      ...(workflow.script ? { ...(args ? { args } : {}), ...(until === undefined ? {} : { until_line: lineOf(until) }) } : {}),
    });
    const steps = refId !== undefined && written[0] && isOpening(written[0]) ? [{ ...written[0], action: "navigate" }, ...written.slice(1)] : written;
    const prepared = prepareSteps(steps, refId !== undefined, this.host.checkerFor(refId, browser), { max: MAX_STEPS, inputs: workflow.inputs.map(({ name }) => name), types: this.types });
    for (const { as, action, fields } of prepared) {
      if (as) this.named.add(as);
      if (action === "script") Object.assign(fields, { cwd, env });
      if (action === "screenshot") Object.assign(fields, { from });
    }
    return prepared;
  }

  private untilIndex(steps = this.steps, until = this.start.until): number {
    if (until === undefined || this.start.workflow.script) return steps.length;
    const index = /^\d+$/.test(until) ? Number(until) - 1 : steps.findIndex(({ as }) => as === until);
    if (index < 0 || index >= steps.length) throw new Error(`until is the number of a step, 1 to ${steps.length}, or the name a step has in "as".`);
    return index;
  }

  private go(allowSubmit?: number): void {
    this.state = "running";
    this.asked = false;
    this.awaitAsk();
    this.stopper = new AbortController();
    const { signal } = this.stopper;
    const last = this.untilIndex();
    const work: Work = async (refId, perform, opened) => {
      this.refId = refId;
      if (signal.aborted) return;
      const runs: StepRun[] = [];
      const pauseBefore = (step: Step, index: number): boolean => {
        this.note(...runs.splice(0));
        if (index > last) {
          this.why = `after step ${last + 1}, as asked`;
          this.asked = true;
        }
        else if (!(opens && index === 0) && this.mustAsk(index, allowSubmit)) this.why = this.askingFor(index);
        else {
          this.current = index;
          if (step.action === "pause") {
            this.state = "waiting";
            return true;
          }
          if (step.submits) this.tried.add(index);
          return false;
        }
        return true;
      };
      this.next = await runSteps(this.steps, perform, runs, { continueOnError: false, signal, opened: opens ? opened : undefined, values: this.values, types: this.types, from: this.next, pauseBefore });
      const failed = runs.at(-1)?.failed === true;
      this.note(...runs);
      if (this.next >= this.steps.length) this.state = "done";
      else if (failed) {
        this.state = "failed";
        this.why = `at step ${this.next + 1} (${this.describe(this.steps[this.next])})`;
        const page = await perform("open", PAGE_AFTER_FAILURE).catch(() => undefined);
        if (page) this.note({ action: "the page now", result: page, failed: false, step: this.next + 1 });
      } else if (this.state !== "waiting") {
        this.state = "paused";
        if (signal.aborted) {
          this.why = `before step ${this.next + 1}, as asked`;
          this.asked = true;
        }
      }
    };
    const opens = this.next === 0 && isOpening({ action: this.steps[0].action, ...this.steps[0].fields });
    if (opens && this.mustAsk(0, allowSubmit)) {
      this.state = "paused";
      this.why = this.askingFor(0);
      return;
    }
    if (opens) this.current = 0;
    if (opens && this.steps[0].submits) this.tried.add(0);
    this.finished = (async () => {
      const url = opens ? String(fillStep(this.steps[0].fields, this.values, this.types).url) : undefined;
      await this.host.hold(opens || this.refId === undefined ? { browser: this.start.browser, url, ownTab: this.start.ownTab } : { refId: this.refId }, work, signal);
      while (this.state === "waiting") {
        const answered = await this.untilAnswered(signal).finally(() => { this.state = "running"; });
        if (!answered) break;
        this.next++;
        if (this.next >= this.steps.length) this.state = "done";
        else await this.host.hold({ refId: this.refId }, work, signal);
      }
      if (this.state === "running") {
        this.state = "paused";
        this.why = `before step ${this.next + 1}, as asked`;
        this.asked = true;
      }
      if (this.state === "done") this.save();
    })().catch((error) => {
      if (this.state !== "running") return;
      this.state = "failed";
      this.why = `at step ${this.next + 1} (${this.describe(this.steps[this.next])})`;
      this.note({ action: this.steps[this.next].action, result: sanitizeError(message(error)), failed: true, step: this.next + 1 });
    });
  }

  private awaitAsk(): void {
    this.nextAsk = new Promise((resolve) => { this.askUser = resolve; });
  }

  private async untilAnswered(signal: AbortSignal): Promise<boolean> {
    const { need, timeout_ms: limit = ANSWER_IN_MS, ...condition } = fillStep(this.steps[this.next].fields, this.values, this.types);
    const text = this.hidden(need) as string;
    const began = Date.now();
    const until = began + Number(limit);
    const help: UserHelp = await this.host.tellUser?.(this.refId!, text).catch(() => undefined) ?? { told: false, clear: () => {} };
    this.need = { text, told: help.told, link: help.link, until };
    this.askUser();
    this.awaitAsk();
    try {
      let met = false;
      let notCarried: Error | undefined;
      for (let lost = 0; Date.now() < until;) {
        await pause(CHECK_MS, undefined, { signal }).catch(() => {});
        if (signal.aborted) return false;
        try {
          await this.host.hold({ refId: this.refId }, async (_, perform) => {
            if (signal.aborted || Date.now() >= until) return;
            const elsewhere = await help.finishedElsewhere?.(condition) === true;
            await perform("wait", { ...condition, timeout_ms: elsewhere ? SAME_HERE_MS : CHECK_LIMIT_MS }).catch((error) => {
              if (!elsewhere) throw error;
              notCarried = new Error(`The user finished in the window, but the private browser does not show it after taking over the login: ${message(error)}. Look at the page${this.next + 2 <= this.steps.length ? `, then go on with ${this.words.from(this.next + 2)} if it is right` : ""}.`);
              throw notCarried;
            });
            met = true;
          }, signal);
          if (signal.aborted) return false;
          if (!met) break;
          this.note({ action: "pause", result: `Answered after ${Math.round((Date.now() - began) / 1000)} seconds.`, failed: false, step: this.next + 1 });
          return true;
        } catch (error) {
          if (notCarried) throw notCarried;
          // A page that is loading or was signed in elsewhere can miss a check or two.
          if (["timeout", "dialog_open"].includes(codeOf(error) as string)) lost = 0;
          else if (++lost === LOST_CHECKS) throw error;
        }
      }
      throw new Error(`The user did not do this in ${Math.round(Number(limit) / 60_000)} minutes: ${text}`);
    } finally {
      this.need = undefined;
      help.clear();
    }
  }

  private mustAsk(index: number, allowed?: number): boolean {
    return index !== allowed && (this.tried.has(index) || this.steps[index].submits === true && !this.start.allowSubmits);
  }

  private askingFor(index: number): string {
    const step = `before step ${index + 1} (${this.describe(this.steps[index])}), which submits`;
    return this.tried.has(index) ? `${step} and was already tried, so it may have gone through. ${this.choices(index, this.steps.length)}` : `${step}. Check the page, then continue with ${this.words.allow}`;
  }

  private choices(index: number, length: number): string {
    return `Check the page, then go on ${index + 2 <= length ? `with ${this.words.from(index + 2)} to skip it, or ` : ""}with ${this.words.from(index + 1)} to do it again`;
  }

  private note(...runs: StepRun[]): void {
    this.unread.push(...runs.map((run) => ({ ...run, result: this.hidden(run.result) as StepResult })));
  }

  private async withoutStored(run: StepRun, inFull: boolean): Promise<StepRun> {
    const { result } = run;
    if (typeof result === "string" || typeof result.result_handle !== "string" || !inFull && this.secrets.length === 0) return run;
    const { result_handle: handle, truncated: _, omitted_chars: __, next_offset: ___, ...rest } = result;
    const field = STORED.find((name) => typeof rest[name] === "string")!;
    const whole = await readStored(handle as string).then((text) => this.hidden(text) as string, () => undefined);
    if (whole === undefined) return { ...run, result: { ...rest, truncated: true } };
    await discardResult(handle as string);
    return { ...run, result: { ...rest, ...inFull ? { [field]: whole } : await storedResult(field, whole) } };
  }

  private save(): void {
    const { saveTo, workflow } = this.start;
    if (!saveTo) return;
    this.start = { ...this.start, saveTo: undefined };
    try {
      saveWorkflow(saveTo, workflow);
      this.why = `saved as ${saveTo}`;
      const unmarked = likelySubmits(workflow.steps);
      if (unmarked.length > 0) this.why += `. Step ${unmarked.join(", ")} looks like it submits something: if so, add "submits": true to it in the file, so a run pauses there unless it is allowed`;
    } catch (error) {
      this.why = `not saved: ${message(error)}`;
    }
  }

  continue(options: { from?: number; until?: string; allowSubmits?: boolean }): void {
    if (this.state === "running") throw new Error(`${this.id} is still running.`);
    if (this.state === "waiting") throw new Error(`${this.id} is waiting for the user, and goes on by itself. Stop it first to skip that step.`);
    if (this.state === "done") throw new Error(`${this.id} is done. Start the workflow again for another run.`);
    const before = this.start;
    const { file } = before.workflow;
    const start = { ...before, ...(file ? { workflow: loadWorkflow(file) } : {}), until: options.until, allowSubmits: options.allowSubmits ?? before.allowSubmits };
    const steps = file ? this.prepare(start.workflow, start) : this.steps;
    const same = (step: Step, other?: Step) => isDeepStrictEqual(step, other);
    const from = options.from === undefined ? this.next : options.from - 1;
    if (from < 0 || from >= steps.length) throw new Error(`from is the number of a step, 1 to ${steps.length}.`);
    if (options.from === undefined && this.steps.slice(0, this.next).some((step, index) => !same(step, steps[index]))) throw new Error("The steps that already ran have changed in the file. Say which step to go on with in from.");
    if (options.from === undefined && this.tried.has(from)) throw new Error(`Step ${from + 1} (${this.describe(steps[from])}) submits and was already tried, so it may have gone through. ${this.choices(from, steps.length)}.`);
    if (this.refId === undefined && from > 0) throw new Error("This run has no open tab. Start the workflow again.");
    this.untilIndex(steps, start.until);
    const { tried, unsure } = triedIn(steps, this.steps, this.tried);
    if (unsure && from < tried.size - 1) throw new Error(`The file changed at or before a step that submits and was already tried, so going back to step ${from + 1} could submit twice. ${tried.size < steps.length ? `Go on with ${this.words.from(tried.size + 1)}, or start` : "Start"} the workflow again.`);
    this.tried = tried;
    this.steps = steps;
    this.start = start;
    this.next = from;
    this.current = -1;
    this.why = "";
    this.go(options.from === undefined ? undefined : from);
  }

  stop(): void {
    this.stopper.abort();
  }

  private describe(step: Step): string {
    const element = describeElement(step.fields);
    if (step.action === "script") return `script ${basename(String(step.fields.file))}`;
    return element ? `${step.action} ${this.hidden(element)}` : step.action;
  }

  private hidden(value: unknown): unknown {
    if (typeof value === "string") {
      let text = value;
      for (const name of this.secrets) {
        const secret = this.values.get(name)!;
        for (const form of new Set([secret, JSON.stringify(secret).slice(1, -1), encodeURIComponent(secret)])) text = text.replaceAll(form, `%{${name}}`);
      }
      return text;
    }
    if (Array.isArray(value)) return value.map((item) => this.hidden(item));
    if (typeof value === "object" && value !== null && this.secrets.length > 0) return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, this.hidden(item)]));
    return value;
  }

  results(): Record<string, string> {
    return Object.fromEntries([...this.named].flatMap((name) => this.values.has(name) ? [[name, this.hidden(this.values.get(name)!) as string]] : []));
  }

  headline(): string {
    const { length } = this.steps;
    if (this.state === "running") return `running step ${Math.max(this.current, this.next) + 1} of ${length}. ${this.words.ask(this.id)}`;
    if (this.state === "waiting") return `waiting for the user at step ${this.next + 1} of ${length}${this.need ? `: ${this.need.text}. ${this.need.told ? "They have a notification" : "No notification could be shown, so tell them"}. ${this.need.link ? `This browser has no window: give them this link, which opens the page in one on this computer: ${this.need.link}. ` : ""}It goes on by itself once that is done, until ${new Date(this.need.until).toISOString()}` : ""}. ${this.words.ask(this.id)}`;
    if (this.state === "done") return `done, ${length} steps${this.why ? `; ${this.why}` : ""}`;
    if (this.state === "failed" && this.tried.has(this.next)) return `failed ${this.why}. It submits, so it may have gone through. ${this.choices(this.next, length)}`;
    return `${this.state} ${this.why}${this.state === "failed" ? `. Fix the page or the step, then ${this.words.goOn(this.id)}` : `. To go on: ${this.words.goOn(this.id)}`}`;
  }

  get ok(): boolean {
    return this.state === "done" || this.state === "waiting" || this.state === "paused" && this.asked;
  }

  get failure(): string | undefined {
    return this.state === "failed" ? String(this.unread.filter((run) => run.failed).at(-1)?.result ?? this.why) : undefined;
  }

  async answer(budget?: number): Promise<string> {
    const tab = this.refId === undefined ? undefined : this.words.tab(this.refId);
    return renderRuns([`run: ${this.id}`, ...(tab ? [tab] : []), `state: ${this.headline()}`], await Promise.all(this.unread.splice(0).map((run) => this.withoutStored(run, budget === Infinity))), budget);
  }
}

class CaseRuns {
  readonly id = newId();
  finished: Promise<void>;
  private readonly done: Array<{ given: Record<string, unknown>; run?: Run; problem?: string }> = [];
  private stopped = false;
  private running?: Run;
  private over = false;

  constructor(private readonly host: TabHost, private readonly cases: Array<Record<string, unknown>>, private readonly begin: (given: Record<string, unknown>) => Run, private readonly secret: Set<string>, private readonly words: Words) {
    for (const given of cases) if (typeof given !== "object" || given === null || Array.isArray(given)) throw new Error("cases is a list of inputs, such as [{\"width\":390},{\"width\":1280}].");
    this.finished = this.all();
  }

  get state(): State {
    if (!this.over) return "running";
    return this.done.every(({ run }) => run?.state === "done") ? "done" : "failed";
  }

  get ok(): boolean {
    return this.state === "done";
  }

  private async all(): Promise<void> {
    for (const given of this.cases) {
      if (this.stopped) break;
      const entry: (typeof this.done)[number] = { given };
      try {
        this.running = entry.run = this.begin(given);
        await entry.run.finished;
      } catch (error) {
        entry.problem = message(error);
      }
      this.done.push(entry);
      if (entry.run?.state === "done" && entry.run.refId) await this.host.close(entry.run.refId).catch(() => {});
    }
    this.over = true;
  }

  continue(): never {
    throw new Error(this.words.caseOf);
  }

  stop(): void {
    this.stopped = true;
    this.running?.stop();
  }

  async answer(_budget?: number): Promise<string> {
    const passed = this.done.filter(({ run }) => run?.state === "done").length;
    const lines = this.done.map(({ given, run, problem }, index) => {
      const shown = Object.fromEntries(Object.entries(given).filter(([name]) => !this.secret.has(name)));
      const named = run?.results() ?? {};
      const end = problem ?? (run!.state === "done" ? "done" : `${run!.headline()}. ${run!.failure ?? ""} ${run!.refId ? `${this.words.openTab(run!.refId)}` : ""}`);
      return `case ${index + 1} ${JSON.stringify(shown)}: ${end}${Object.keys(named).length > 0 ? ` ${JSON.stringify(named)}` : ""}`;
    });
    const head = `state: ${this.state === "running" ? `running case ${this.done.length + 1} of ${this.cases.length}. ${this.words.ask(this.id)}` : `${passed} of ${this.cases.length} cases done${this.done.length < this.cases.length ? `, ${this.cases.length - this.done.length} not run` : ""}`}`;
    return [`run: ${this.id}`, head, ...lines].join("\n");
  }
}

export class Runs {
  private readonly known = new Map<string, Run | CaseRuns>();

  constructor(private readonly host: TabHost, private readonly types: FieldTypes, private readonly options: { answerMs?: number; budget?: number; words?: Words } = {}) {}

  private get words(): Words {
    return this.options.words ?? TOOL_WORDS;
  }

  begin(start: Start): Run {
    return this.keep(new Run(this.host, this.types, start, this.words));
  }

  beginCases(start: Omit<Start, "given">, cases: Array<Record<string, unknown>>, shared: Record<string, unknown>): CaseRuns {
    if (cases.length === 0 || cases.length > MAX_CASES) throw new Error(`cases must hold 1 to ${MAX_CASES} sets of inputs.`);
    if (start.workflow.steps.some((step) => step?.action === "pause")) throw new Error("A workflow with a pause cannot run in cases, since each would ask the user again. Do the pause once first; its login stays in that browser for the cases.");
    const secret = new Set(start.workflow.inputs.filter((input) => input.secret).map((input) => input.name));
    return this.keep(new CaseRuns(this.host, cases, (given) => this.keep(new Run(this.host, this.types, { ...start, ownTab: true, given: { ...shared, ...given } }, this.words)), secret, this.words));
  }

  find(id: string): Run | CaseRuns {
    const run = this.known.get(id);
    if (!run) throw new Error(`There is no run ${id}. ${this.words.gone}`);
    return run;
  }

  private keep<T extends Run | CaseRuns>(run: T): T {
    this.known.set(run.id, run);
    for (const [id, old] of this.known) {
      if (this.known.size <= KEPT_RUNS) break;
      if (old.state !== "running" && old.state !== "waiting") this.known.delete(id);
    }
    return run;
  }

  async wait(run: Run | CaseRuns, signal?: AbortSignal, forUser = false): Promise<Answer> {
    let timer: NodeJS.Timeout | undefined;
    const { answerMs = ANSWER_MS, budget } = this.options;
    const enough = new Promise<void>((resolve) => { if (Number.isFinite(answerMs)) timer = setTimeout(resolve, answerMs); });
    const cancelled = new Promise<void>((resolve) => {
      const stop = () => {
        run.stop();
        resolve();
      };
      if (signal?.aborted) stop();
      signal?.addEventListener("abort", stop, { once: true });
      void run.finished.finally(() => signal?.removeEventListener("abort", stop));
      void enough.then(() => signal?.removeEventListener("abort", stop));
    });
    await Promise.race([run.finished, enough, cancelled, ...(run instanceof Run ? [!forUser && run.state === "waiting" ? undefined : run.nextAsk] : [])]);
    clearTimeout(timer);
    const { id, state, ok } = run;
    return { id, state, ok, text: await run.answer(budget) };
  }
}
