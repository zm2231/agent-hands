import { randomBytes } from "node:crypto";
import { fillStep, prepareSteps, renderRuns, runSteps, type Fields, type FieldTypes, type Perform, type Step, type StepResult, type StepRun } from "./batch.js";
import { describeElement } from "./naming.js";
import { likelySubmits, loadWorkflow, saveWorkflow, type Workflow } from "./workflow-file.js";
import { sanitizeError } from "../kernel/sanitize.js";

const MAX_STEPS = 200;
const MAX_CASES = 50;
const KEPT_RUNS = 30;
const ANSWER_MS = 90_000;
const PAGE_AFTER_FAILURE = { response_length: "short" };

type Work = (refId: string, perform: Perform, opened?: StepResult) => Promise<void>;
export interface TabHost {
  checkerFor(refId: string | undefined, browser: string | undefined): (args: Fields) => { action: string; fields: Fields };
  hold(at: { refId?: string; browser?: string; url?: string }, work: Work, signal: AbortSignal): Promise<void>;
  close(refId: string): Promise<unknown>;
}
export interface Start { workflow: Workflow; given: Record<string, unknown>; refId?: string; browser?: string; until?: string; allowSubmits: boolean; saveTo?: string }
type State = "running" | "paused" | "failed" | "done";

const message = (error: unknown) => error instanceof Error ? error.message : String(error);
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

class Run {
  readonly id = newId();
  state: State = "running";
  refId?: string;
  finished: Promise<void> = Promise.resolve();
  private steps: Step[];
  private readonly values: Map<string, string>;
  private readonly secrets: string[];
  private next = 0;
  private current = -1;
  private why = "";
  private unread: StepRun[] = [];
  private stopper = new AbortController();
  private readonly named = new Set<string>();

  constructor(private readonly host: TabHost, private readonly types: FieldTypes, private start: Start) {
    this.values = valuesFor(start.workflow, start.given);
    this.secrets = start.workflow.inputs.flatMap(({ name, secret }) => secret && this.values.get(name) ? [name] : []);
    this.steps = this.prepare(start.workflow);
    this.untilIndex();
    this.refId = start.refId;
    this.go();
  }

  private prepare(workflow: Workflow): Step[] {
    const { refId, browser } = this.start;
    const steps = refId !== undefined && workflow.steps[0] && isOpening(workflow.steps[0]) ? [{ ...workflow.steps[0], action: "navigate" }, ...workflow.steps.slice(1)] : workflow.steps;
    const prepared = prepareSteps(steps, refId !== undefined, this.host.checkerFor(refId, browser), { max: MAX_STEPS, inputs: workflow.inputs.map(({ name }) => name), types: this.types });
    for (const { as } of prepared) if (as) this.named.add(as);
    return prepared;
  }

  private untilIndex(): number {
    const { until } = this.start;
    if (until === undefined) return this.steps.length;
    const index = /^\d+$/.test(until) ? Number(until) - 1 : this.steps.findIndex(({ as }) => as === until);
    if (index < 0 || index >= this.steps.length) throw new Error(`until is the number of a step, 1 to ${this.steps.length}, or the name a step has in "as".`);
    return index;
  }

  private go(allowSubmit?: number): void {
    this.state = "running";
    this.stopper = new AbortController();
    const { signal } = this.stopper;
    const last = this.untilIndex();
    const work: Work = async (refId, perform, opened) => {
      this.refId = refId;
      if (signal.aborted) return;
      const runs: StepRun[] = [];
      const pauseBefore = (step: Step, index: number): boolean => {
        this.note(...runs.splice(0));
        if (index > last) this.why = `after step ${last + 1}, as asked`;
        else if (step.submits && !this.start.allowSubmits && index !== allowSubmit) this.why = `before step ${index + 1} (${this.describe(step)}), which submits. Check the page, then continue with allow_submits true`;
        else {
          this.current = index;
          return false;
        }
        return true;
      };
      this.next = await runSteps(this.steps, perform, runs, { continueOnError: false, signal, opened, values: this.values, types: this.types, from: this.next, pauseBefore });
      const failed = runs.at(-1)?.failed === true;
      this.note(...runs);
      if (this.next >= this.steps.length) this.state = "done";
      else if (failed) {
        this.state = "failed";
        this.why = `at step ${this.next + 1} (${this.describe(this.steps[this.next])})`;
        const page = await perform("open", PAGE_AFTER_FAILURE).catch(() => undefined);
        if (page) this.note({ action: "the page now", result: page, failed: false, step: this.next + 1 });
      } else {
        this.state = "paused";
        if (signal.aborted) this.why = `before step ${this.next + 1}, as asked`;
      }
    };
    const opens = this.next === 0 && isOpening({ action: this.steps[0].action, ...this.steps[0].fields });
    if (opens) this.current = 0;
    this.finished = (async () => {
      const url = opens ? String(fillStep(this.steps[0].fields, this.values, this.types).url) : undefined;
      await this.host.hold(opens ? { browser: this.start.browser, url } : { refId: this.refId }, work, signal);
      if (this.state === "running") {
        this.state = "paused";
        this.why = `before step ${this.next + 1}, as asked`;
      }
      if (this.state === "done") this.save();
    })().catch((error) => {
      if (this.state !== "running") return;
      this.state = "failed";
      this.why = `at step ${this.next + 1} (${this.describe(this.steps[this.next])})`;
      this.note({ action: this.steps[this.next].action, result: sanitizeError(message(error)), failed: true, step: this.next + 1 });
    });
  }

  private note(...runs: StepRun[]): void {
    this.unread.push(...runs.map((run) => ({ ...run, result: this.hidden(run.result) as StepResult })));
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
    if (this.state === "done") throw new Error(`${this.id} is done. Start the workflow again for another run.`);
    const { file } = this.start.workflow;
    const before = this.start;
    if (file) this.start = { ...before, workflow: loadWorkflow(file) };
    const steps = file ? this.prepare(this.start.workflow) : this.steps;
    const from = options.from === undefined ? this.next : options.from - 1;
    const refuse = (why: string) => {
      this.start = before;
      return new Error(why);
    };
    if (from < 0 || from >= steps.length) throw refuse(`from is the number of a step, 1 to ${steps.length}.`);
    if (options.from === undefined && this.steps.slice(0, this.next).some((step, index) => JSON.stringify(step) !== JSON.stringify(steps[index]))) throw refuse("The steps that already ran have changed in the file. Say which step to go on with in from.");
    if (options.from === undefined && this.current === this.next && this.steps[this.next].submits) {
      throw refuse(`Step ${this.next + 1} (${this.describe(this.steps[this.next])}) submits and was already tried, so it may have gone through. Check the page, then continue with from ${this.next + 2 <= steps.length ? `${this.next + 2} to skip it, or ` : ""}${this.next + 1} to do it again.`);
    }
    if (this.refId === undefined && from > 0) throw refuse("This run has no open tab. Start the workflow again.");
    this.steps = steps;
    this.start = { ...this.start, until: options.until, allowSubmits: options.allowSubmits ?? before.allowSubmits };
    try {
      this.untilIndex();
    } catch (error) {
      throw refuse(message(error));
    }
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
    if (this.state === "running") return `running step ${Math.max(this.current, this.next) + 1} of ${length}. Ask again with "run":"${this.id}"`;
    if (this.state === "done") return `done, ${length} steps${this.why ? `; ${this.why}` : ""}`;
    return `${this.state} ${this.why}${this.state === "failed" ? `. Fix the page or the step, then "run":"${this.id}","continue":true` : `. To go on: "run":"${this.id}","continue":true`}`;
  }

  get failure(): string | undefined {
    return this.state === "failed" ? String(this.unread.filter((run) => run.failed).at(-1)?.result ?? this.why) : undefined;
  }

  answer(): Promise<string> {
    const runs = this.unread.splice(0);
    return renderRuns([`run: ${this.id}`, ...(this.refId ? [`ref_id: ${this.refId}`] : []), `state: ${this.headline()}`], runs);
  }
}

class CaseRuns {
  readonly id = newId();
  finished: Promise<void>;
  private readonly done: Array<{ given: Record<string, unknown>; run?: Run; problem?: string }> = [];
  private stopped = false;
  private running?: Run;
  private over = false;

  constructor(private readonly host: TabHost, private readonly cases: Array<Record<string, unknown>>, private readonly begin: (given: Record<string, unknown>) => Run, private readonly secret: Set<string>) {
    for (const given of cases) if (typeof given !== "object" || given === null || Array.isArray(given)) throw new Error("cases is a list of inputs, such as [{\"width\":390},{\"width\":1280}].");
    this.finished = this.all();
  }

  get state(): State {
    if (!this.over) return "running";
    return this.done.every(({ run }) => run?.state === "done") ? "done" : "failed";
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
    throw new Error("Continue one case by its own run id.");
  }

  stop(): void {
    this.stopped = true;
    this.running?.stop();
  }

  async answer(): Promise<string> {
    const passed = this.done.filter(({ run }) => run?.state === "done").length;
    const lines = this.done.map(({ given, run, problem }, index) => {
      const shown = Object.fromEntries(Object.entries(given).filter(([name]) => !this.secret.has(name)));
      const named = run?.results() ?? {};
      const end = problem ?? (run!.state === "done" ? "done" : `${run!.headline()}. ${run!.failure ?? ""} ${run!.refId ? `Its tab is open: ${run!.refId}` : ""}`);
      return `case ${index + 1} ${JSON.stringify(shown)}: ${end}${Object.keys(named).length > 0 ? ` ${JSON.stringify(named)}` : ""}`;
    });
    const head = `state: ${this.state === "running" ? `running case ${this.done.length + 1} of ${this.cases.length}. Ask again with "run":"${this.id}"` : `${passed} of ${this.cases.length} cases done${this.done.length < this.cases.length ? `, ${this.cases.length - this.done.length} not run` : ""}`}`;
    return [`run: ${this.id}`, head, ...lines].join("\n");
  }
}

export class Runs {
  private readonly known = new Map<string, Run | CaseRuns>();

  constructor(private readonly host: TabHost, private readonly types: FieldTypes, private readonly answerMs = ANSWER_MS) {}

  start(start: Start, signal?: AbortSignal): Promise<{ text: string; failed: boolean }> {
    return this.wait(this.keep(new Run(this.host, this.types, start)), signal);
  }

  cases(start: Omit<Start, "given">, cases: Array<Record<string, unknown>>, shared: Record<string, unknown>, signal?: AbortSignal): Promise<{ text: string; failed: boolean }> {
    if (cases.length === 0 || cases.length > MAX_CASES) throw new Error(`cases must hold 1 to ${MAX_CASES} sets of inputs.`);
    const secret = new Set(start.workflow.inputs.filter((input) => input.secret).map((input) => input.name));
    return this.wait(this.keep(new CaseRuns(this.host, cases, (given) => this.keep(new Run(this.host, this.types, { ...start, given: { ...shared, ...given } })), secret)), signal);
  }

  find(id: string): Run | CaseRuns {
    const run = this.known.get(id);
    if (!run) throw new Error(`There is no run ${id}. Runs are kept until agent-hands restarts, the last ${KEPT_RUNS} of them.`);
    return run;
  }

  private keep<T extends Run | CaseRuns>(run: T): T {
    this.known.set(run.id, run);
    for (const [id, old] of this.known) {
      if (this.known.size <= KEPT_RUNS) break;
      if (old.state !== "running") this.known.delete(id);
    }
    return run;
  }

  async wait(run: Run | CaseRuns, signal?: AbortSignal): Promise<{ text: string; failed: boolean }> {
    let timer: NodeJS.Timeout | undefined;
    const enough = new Promise<void>((resolve) => { timer = setTimeout(resolve, this.answerMs); });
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
    await Promise.race([run.finished, enough, cancelled]);
    clearTimeout(timer);
    return { text: await run.answer(), failed: run.state === "failed" };
  }
}
