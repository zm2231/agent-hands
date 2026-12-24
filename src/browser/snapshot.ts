// Snapshot: structured, bounded page view from the accessibility tree.

import type { Download } from "@zmerchant/browser-tabs";
import { cut } from "../kernel/cut.js";
import { changesBetween, PageHistory, type PageLine, type PageRead } from "./page-history.js";

const SNAPSHOT_LIMITS: Record<string, number> = {
  short: 60,
  medium: 140,
  long: 300,
};

const OUTPUT_BUDGET_BYTES = 38_000;
const FIELD_CAPS = {
  title: 1000,
  url: 8000,
  pattern: 2000,
};

export interface ContentLine {
  line: number;
  text: string;
  element_id?: number;
}

export interface SnapshotResult {
  ref_id: string;
  title: string;
  url: string;
  status?: number;
  settled?: false;
  opened?: Array<{ ref_id: string; url: string }>;
  opened_more?: number;
  downloads?: Download[];
  revision?: string;
  result?: string;
  changes?: string;
  lineno: number;
  content: ContentLine[];
  pattern?: string;
  truncated?: boolean;
  next_lineno?: number;
}

function byteCap(s: string, maxBytes: number): string {
  const bytes = Buffer.from(s, "utf8");
  if (bytes.length <= maxBytes) return s;
  let end = maxBytes;
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end--;
  return bytes.toString("utf8", 0, end);
}

function oneLine(s: string): string {
  return s.replace(/\s*[\r\n\u2028\u2029]\s*/g, " ").replace(/[\u0000-\u001f\u007f]/g, " ");
}

const RESERVED_LINE = /^\s*(\[\d+\]|(ref_id|title|url|status|revision|result|settled|opened|opened_more|download|changes|pattern|lines|next_lineno):)/i;

// Page text that looks like an element or header line is escaped so a page cannot forge one.
function escapeLine(raw: string, elementId?: number): string {
  const text = oneLine(raw);
  return elementId == null && RESERVED_LINE.test(text) ? `\\${text.trimStart()}` : text;
}

export function describeDownload({ id, name, state, file, bytes, error }: Download): string {
  if (state === "done") return `${name} (${bytes} bytes) is in ${file}`;
  return state === "failed" ? `${name} failed: ${error}` : `${name} is still downloading as ${id}`;
}

export function renderSnapshot(result: SnapshotResult): string {
  const header = [
    `ref_id: ${result.ref_id}`,
    `title: ${result.title}`,
    `url: ${result.url}`,
  ];
  if (result.result) header.splice(1, 0, `result: ${oneLine(result.result)}`);
  if (result.status) header.push(`status: ${result.status} (the server answered with an error)`);
  if (result.revision) header.push(`revision: ${result.revision}`);
  if (result.settled === false) header.push("settled: false (still loading after 2 seconds; open this ref_id again to see the rest)");
  for (const tab of result.opened ?? []) header.push(`opened: ${tab.ref_id} ${tab.url}`);
  if (result.opened_more) header.push(`opened_more: ${result.opened_more} (use tabs to list them)`);
  for (const file of result.downloads ?? []) header.push(`download: ${oneLine(describeDownload(file))}`);
  if (result.changes) header.push(`changes: ${result.changes}`);
  if (result.pattern) header.push(`pattern: ${oneLine(result.pattern)}`);
  const last = result.content.at(-1);
  if (last) header.push(`lines: ${result.content[0].line}-${last.line}`);
  else if (!result.changes) header.push("lines: none");
  if (result.next_lineno) header.push(`next_lineno: ${result.next_lineno}`);
  return [...header, "", ...result.content.map((line) => escapeLine(line.text, line.element_id))].join("\n");
}

export interface WindowOptions {
  pattern?: string;
  lineno?: number;
  responseLength?: string;
  lead?: (index: number) => string | undefined;
  landed?: Pick<SnapshotResult, "status" | "settled" | "opened" | "opened_more" | "downloads" | "revision" | "result" | "changes">;
}

export interface ReadOptions extends WindowOptions {
  history?: PageHistory;
  since?: string;
}

// Shows a page, or only what changed in it since an earlier read.
export function showPage(refId: string, { title, url, lines }: PageRead, { history, since, ...options }: ReadOptions): SnapshotResult {
  if (!history || options.pattern) {
    return fitLines(refId, title, url, lines, history ? { ...options, landed: { ...options.landed, revision: history.add(lines) } } : options);
  }
  const before = since === undefined ? undefined : history.get(since);
  const landed = { ...options.landed, revision: history.add(lines) };
  if (since === undefined) return fitLines(refId, title, url, lines, { ...options, landed });
  if (!before) return fitLines(refId, title, url, lines, { ...options, landed: { ...landed, changes: `revision ${cut(oneLine(since), 20)} is no longer kept, so this is the whole page` } });
  const changes = changesBetween(before, lines);
  if (!changes) return fitLines(refId, title, url, lines, { ...options, landed: { ...landed, changes: `most of the page since ${since}, so this is the whole page` } });
  const count = (sign: string) => changes.filter((change) => change.sign === sign).length;
  const said = changes.length === 0 ? `none since ${since}` : `${count("-")} lines removed, ${count("+")} added since ${since}`;
  return fitLines(refId, title, url, changes.map(({ sign, line }) => ({ text: `${sign} ${escapeLine(line.text, line.elementId)}` })), {
    ...options,
    landed: { ...landed, changes: said },
    // A window that starts inside a group says where in the page it is.
    lead: (index) => changes[index].sign === "@" ? undefined : `@ line ${changes[index].at}`,
  });
}

// Keeps the lines that match, start at lineno and fit one answer.
export function fitLines(refId: string, title: string, url: string, allLines: PageLine[], options: WindowOptions): SnapshotResult {
  const lineno = Math.max(options.lineno ?? 1, 1);
  const limit = SNAPSHOT_LIMITS[options.responseLength ?? "medium"] ?? 140;

  // Filter by pattern.
  let filtered = allLines;
  if (options.pattern) {
    const lower = options.pattern.toLowerCase();
    filtered = allLines.filter((l) => l.text.toLowerCase().includes(lower));
  }

  // Apply line window.
  const startIdx = lineno - 1;
  const windowed = filtered.slice(startIdx, startIdx + limit);
  const hasMore = startIdx + limit < filtered.length;

  // Build content lines.
  const content: ContentLine[] = [];

  for (let i = 0; i < windowed.length; i++) {
    const item = windowed[i];
    const cl: ContentLine = {
      line: startIdx + i + 1,
      text: item.text,
    };
    if (item.elementId != null) {
      cl.element_id = item.elementId;
    }
    content.push(cl);
  }

  const lead = content.length > 0 ? options.lead?.(startIdx) : undefined;
  if (lead) content.unshift({ line: startIdx + 1, text: lead });

  const cappedPattern = options.pattern
    ? byteCap(cut(options.pattern, FIELD_CAPS.pattern), 4_000)
    : undefined;

  const result: SnapshotResult = {
    ref_id: refId,
    title: byteCap(cut(oneLine(title), FIELD_CAPS.title), 2_000),
    url: byteCap(cut(oneLine(url), FIELD_CAPS.url), 8_000),
    lineno,
    content,
    ...options.landed,
  };
  if (cappedPattern) result.pattern = cappedPattern;

  while (Buffer.byteLength(renderSnapshot(result), "utf8") > OUTPUT_BUDGET_BYTES && result.content.length > 0) {
    const removed = result.content.pop()!;
    result.truncated = true;
    result.next_lineno = removed.line;
  }

  if (hasMore && !result.truncated && !result.next_lineno) {
    result.next_lineno = startIdx + windowed.length + 1;
  }

  return result;
}
