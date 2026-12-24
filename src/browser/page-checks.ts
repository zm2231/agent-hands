import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { inPage, type Helpers, type Problem } from "./layout.js";

export type Accessibility = { problems: Problem[]; more_problems?: number; undecided?: string[]; frames_not_checked?: number };
export type Speed = {
  first_byte_ms: number; first_paint_ms?: number; main_content_ms?: number; main_content?: string; loaded_ms?: number;
  layout_shift: number; blocked_ms: number; requests: number; more_requests?: true; downloaded_kb: number; sizes_unknown?: number; problems: Problem[]; not_measured?: string;
};
type AxeNode = { element?: Element; html: string } & Record<"any" | "all" | "none", Array<{ message: string }>>;
type AxeResult = { help: string; impact?: string; nodes: AxeNode[] };
type Axe = { run(target: Element | Document, options: object): Promise<{ violations: AxeResult[]; incomplete: AxeResult[] }> };
type Shift = PerformanceEntry & { value: number; hadRecentInput: boolean; sources: Array<{ node?: Node | null }> };
type Largest = PerformanceEntry & { element?: Element | null; url?: string };

async function accessibility({ nameOf, selectorOf, axe }: Helpers & { axe: Axe }, target?: Element): Promise<Accessibility> {
  const MOST = 40;
  const EACH = 5;
  const WCAG = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];
  const WORST = ["critical", "serious", "moderate", "minor"];
  const { violations, incomplete } = await axe.run(target ?? document, { runOnly: { type: "tag", values: WCAG }, resultTypes: ["violations", "incomplete"], elementRef: true, iframes: false });
  const worst = violations.sort((a, b) => WORST.indexOf(a.impact ?? "minor") - WORST.indexOf(b.impact ?? "minor"));
  let more = 0;
  const problems = worst.flatMap(({ help, impact, nodes }) => {
    more += Math.max(nodes.length - EACH, 0);
    return nodes.slice(0, EACH).map(({ element, html, any, all, none }) => ({
      problem: `${help} (${impact})`,
      ...(element ? { element: nameOf(element), selector: selectorOf(element) } : { element: html.slice(0, 80) }),
      detail: [...all, ...none, ...any.slice(0, 1)].map(({ message }) => message).join("; "),
    }));
  });
  more += Math.max(problems.length - MOST, 0);
  const framesIn = (root: ParentNode): number => [...root.querySelectorAll("*")].reduce((count, element) => count + (element.shadowRoot ? framesIn(element.shadowRoot) : 0) + (element.matches("iframe, frame") ? 1 : 0), 0);
  const frames = framesIn(target ?? document) + (target?.shadowRoot ? framesIn(target.shadowRoot) : 0) + (target?.matches("iframe, frame") ? 1 : 0);
  return {
    problems: problems.slice(0, MOST),
    ...(more ? { more_problems: more } : {}),
    ...(incomplete.length ? { undecided: incomplete.map(({ help, nodes }) => `${help} (${nodes.length})`) } : {}),
    ...(frames ? { frames_not_checked: frames } : {}),
  };
}

async function speed({ nameOf, selectorOf }: Helpers): Promise<Speed> {
  const recorded = <T extends PerformanceEntry>(type: string) => new Promise<T[]>((done) => {
    const observer = new PerformanceObserver((list) => finish(list.getEntries()));
    const finish = (entries: PerformanceEntry[]) => {
      observer.disconnect();
      done(entries as T[]);
    };
    observer.observe({ type, buffered: true });
    setTimeout(() => finish(observer.takeRecords()), 200);
  });
  const [largest, shifts, tasks] = await Promise.all([recorded<Largest>("largest-contentful-paint"), recorded<Shift>("layout-shift"), recorded("longtask")]);
  const [page] = performance.getEntriesByType("navigation") as PerformanceNavigationTiming[];
  const files = performance.getEntriesByType("resource") as PerformanceResourceTiming[];
  const paint = performance.getEntriesByName("first-contentful-paint")[0]?.startTime;
  const main = largest.at(-1);
  const begun = (page as PerformanceNavigationTiming & { activationStart?: number }).activationStart ?? 0;
  const ms = (time: number) => Math.max(Math.round(time - begun), 0);
  const FULL = 250;
  const LOADED_AFTER_MS = 5000;
  const seconds = (time: number) => `${(time / 1000).toFixed(1)} s`;
  const problems: Problem[] = [];

  let shift = 0;
  let worst: Shift[] = [];
  let run: Shift[] = [];
  for (const entry of shifts.filter(({ hadRecentInput }) => !hadRecentInput)) {
    const joins = run.length > 0 && entry.startTime - run.at(-1)!.startTime < 1000 && entry.startTime - run[0].startTime < 5000;
    run = joins ? [...run, entry] : [entry];
    const sum = run.reduce((total, { value }) => total + value, 0);
    if (sum > shift) [shift, worst] = [sum, run];
  }
  const loadEnds = (page.loadEventEnd || Infinity) + LOADED_AFTER_MS;
  const loading = tasks.filter(({ startTime }) => startTime >= (paint ?? 0) && startTime <= loadEnds);
  const blocked = loading.reduce((total, { duration }) => total + Math.max(duration - 50, 0), 0);

  const first = ms(page.responseStart);
  if (first > 800) problems.push({ problem: "the server answered late", detail: `after ${seconds(first)}; aim for under 0.8 s` });
  const holding = files.filter((file) => (file as PerformanceResourceTiming & { renderBlockingStatus?: string }).renderBlockingStatus === "blocking" && file.responseEnd <= (paint ?? 0)).sort((a, b) => b.responseEnd - a.responseEnd);
  if (paint !== undefined && ms(paint) > 1800) problems.push({ problem: "nothing showed for a long time", detail: `the first text or picture came after ${seconds(ms(paint))}; aim for under 1.8 s${holding.length ? `. It waited for ${holding.slice(0, 3).map(({ name, responseEnd }) => `${name.slice(0, 120)} (until ${seconds(ms(responseEnd))})`).join(", ")}` : ""}` });
  if (main && ms(main.startTime) > 2500) problems.push({ problem: "the main content came late", ...(main.element ? { element: nameOf(main.element), selector: selectorOf(main.element) } : {}), detail: `after ${seconds(ms(main.startTime))}; aim for under 2.5 s${main.url ? `. It is ${main.url.slice(0, 160)}` : ""}` });
  if (shift > 0.1) {
    const by = new Map<Element, number>();
    for (const { value, sources } of worst) {
      for (const { node } of sources) {
        const element = node instanceof Element ? node : node?.parentElement;
        if (element?.isConnected) by.set(element, Math.max(by.get(element) ?? 0, value));
      }
    }
    const moved = [...by].sort((a, b) => b[1] - a[1]).slice(0, 5);
    const detail = `${seconds(ms(worst[0].startTime))} after the load began. The page's shift is ${shift.toFixed(2)}; aim for under 0.1`;
    if (moved.length === 0) problems.push({ problem: "the page jumped", detail });
    for (const [element, value] of moved) problems.push({ problem: "it jumped while the page was in use", element: nameOf(element), selector: selectorOf(element), detail: `by ${value.toFixed(2)}, ${detail}` });
  }
  if (blocked > 200) problems.push({ problem: "scripts blocked the page", detail: `for ${seconds(blocked)} in all, the longest ${seconds(Math.max(...loading.map(({ duration }) => duration)))}; aim for under 0.2 s` });

  const unknown = files.filter(({ transferSize, decodedBodySize, name }) => transferSize === 0 && decodedBodySize === 0 && new URL(name, location.href).origin !== location.origin).length;
  return {
    first_byte_ms: first,
    ...(paint === undefined ? {} : { first_paint_ms: ms(paint) }),
    ...(main ? { main_content_ms: ms(main.startTime), ...(main.element ? { main_content: `${nameOf(main.element)}, ${selectorOf(main.element)}` } : {}) } : {}),
    ...(page.loadEventEnd ? { loaded_ms: ms(page.loadEventEnd) } : {}),
    layout_shift: Math.round(shift * 1000) / 1000,
    blocked_ms: Math.round(blocked),
    requests: files.length + 1,
    ...(files.length >= FULL ? { more_requests: true as const } : {}),
    downloaded_kb: Math.round([page, ...files].reduce((total, { transferSize }) => total + transferSize, 0) / 1024),
    ...(unknown ? { sizes_unknown: unknown } : {}),
    problems,
    ...(paint === undefined || !main ? { not_measured: "Chrome did not record when the content showed, as happens in a tab that was not in front while it loaded, or a page with no content yet" } : {}),
  };
}

let axeSource: string | undefined;

export function accessibilityScript(): string {
  axeSource ??= readFileSync(createRequire(import.meta.url).resolve("axe-core/axe.min.js"), "utf8");
  return inPage(accessibility, `, axe: (() => { const [module, exports, define] = []; const own = Object.getOwnPropertyDescriptor(window, "axe"); try { if (!own || own.configurable) Object.defineProperty(window, "axe", { value: undefined, writable: true, configurable: true }); ${axeSource}\n; return window.axe; } finally { if (own) Object.defineProperty(window, "axe", own); else delete window.axe; } })()`);
}

export const speedScript = inPage(speed);
