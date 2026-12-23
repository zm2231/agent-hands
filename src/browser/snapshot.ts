// Snapshot: structured, bounded page view from the accessibility tree.

import type { CDPClient } from "./cdp/types.js";

const SNAPSHOT_LIMITS: Record<string, number> = {
  short: 60,
  medium: 140,
  long: 300,
};

const OUTPUT_BUDGET_BYTES = 38_000;
const TEXT_PIECE_LEN = 700;
const FIELD_CAPS = {
  title: 1000,
  url: 8000,
  pattern: 2000,
  elementName: 2000,
  elementValue: 4000,
  role: 128,
};

const INTERACTIVE_ROLES = new Set([
  "button", "checkbox", "combobox", "link", "listbox", "menuitem",
  "option", "menuitemcheckbox", "menuitemradio", "radio", "searchbox",
  "slider", "spinbutton", "switch", "tab", "textbox", "treeitem",
]);

const SKIP_ROLES = new Set(["none", "generic", "InlineTextBox"]);

export interface ContentLine {
  line: number;
  text: string;
  element_id?: number;
}

export interface SnapshotResult {
  ref_id: string;
  title: string;
  url: string;
  settled?: false;
  opened?: Array<{ ref_id: string; url: string }>;
  opened_more?: number;
  lineno: number;
  content: ContentLine[];
  pattern?: string;
  truncated?: boolean;
  next_lineno?: number;
}

function cap(s: string, max: number): string {
  return s.length > max ? s.slice(0, max) : s;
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

const RESERVED_LINE = /^\s*(\[\d+\]|(ref_id|title|url|pattern|lines|next_lineno):)/i;

// Page text that looks like an element or header line is escaped so a page cannot forge one.
function renderLine(line: ContentLine): string {
  const text = oneLine(line.text);
  return line.element_id == null && RESERVED_LINE.test(text) ? `\\${text.trimStart()}` : text;
}

export function renderSnapshot(result: SnapshotResult): string {
  const header = [
    `ref_id: ${result.ref_id}`,
    `title: ${result.title}`,
    `url: ${result.url}`,
  ];
  if (result.settled === false) header.push("settled: false (still loading after 2 seconds; open this ref_id again to see the rest)");
  for (const tab of result.opened ?? []) header.push(`opened: ${tab.ref_id} ${tab.url}`);
  if (result.opened_more) header.push(`opened_more: ${result.opened_more} (use tabs to list them)`);
  if (result.pattern) header.push(`pattern: ${oneLine(result.pattern)}`);
  const last = result.content.at(-1);
  header.push(last ? `lines: ${result.content[0].line}-${last.line}` : "lines: none");
  if (result.next_lineno) header.push(`next_lineno: ${result.next_lineno}`);
  return [...header, "", ...result.content.map(renderLine)].join("\n");
}

export interface WindowOptions {
  pattern?: string;
  lineno?: number;
  responseLength?: string;
  landed?: Pick<SnapshotResult, "settled" | "opened" | "opened_more">;
}

export interface SnapshotLine {
  text: string;
  elementId?: number;
}

// Keeps the lines that match, start at lineno and fit one answer.
export function fitLines(refId: string, title: string, url: string, allLines: SnapshotLine[], options: WindowOptions): SnapshotResult {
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

  const cappedPattern = options.pattern
    ? byteCap(cap(options.pattern, FIELD_CAPS.pattern), 4_000)
    : undefined;

  const result: SnapshotResult = {
    ref_id: refId,
    title: byteCap(cap(oneLine(title), FIELD_CAPS.title), 2_000),
    url: byteCap(cap(oneLine(url), FIELD_CAPS.url), 8_000),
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

export async function takeSnapshot(
  cdp: CDPClient,
  sessionId: string,
  refId: string,
  elementRefs: Map<number, number>,
  options: WindowOptions = {}
): Promise<SnapshotResult> {
  // Clear element refs.
  elementRefs.clear();
  let nextElementId = 1;

  // Get page title and url.
  let title = "";
  let url = "";
  try {
    const evalResult = await cdp.send("Runtime.evaluate", {
      expression: "({title: document.title, url: location.href})",
      returnByValue: true,
    }, sessionId);
    const value = (evalResult.result as any)?.value;
    if (value) {
      title = cap(oneLine(String(value.title ?? "")), FIELD_CAPS.title);
      url = cap(oneLine(String(value.url ?? "")), FIELD_CAPS.url);
    }
  } catch {
    // Non-fatal.
  }

  // Get accessibility tree.
  const axResult = await cdp.send("Accessibility.getFullAXTree", {}, sessionId);
  const nodes = (axResult.nodes as any[]) ?? [];

  // Build lines from the tree.
  const allLines: SnapshotLine[] = [];

  for (const node of nodes) {
    const role = String(node.role?.value ?? "");
    const name = String(node.name?.value ?? "");
    const value = String(node.value?.value ?? "");
    const backendDOMNodeId = node.backendDOMNodeId as number | undefined;

    if (SKIP_ROLES.has(role)) continue;
    if (!name && !value && role !== "heading" && role !== "image") continue;

    if (role === "StaticText") {
      // Coalesce into previous text.
      const text = cap(name || value, TEXT_PIECE_LEN);
      if (text) {
        if (allLines.length > 0 && !allLines[allLines.length - 1].elementId) {
          const prev = allLines[allLines.length - 1];
          if (prev.text.length + text.length <= TEXT_PIECE_LEN) {
            prev.text += " " + text;
            continue;
          }
        }
        allLines.push({ text });
      }
      continue;
    }

    if (role === "heading") {
      allLines.push({ text: `## ${cap(name, FIELD_CAPS.elementName)}` });
      continue;
    }

    if (role === "image") {
      allLines.push({ text: `[image: ${cap(name || "unnamed", FIELD_CAPS.elementName)}]` });
      continue;
    }

    if (INTERACTIVE_ROLES.has(role) && backendDOMNodeId != null) {
      const id = nextElementId++;
      // Element ref stored temporarily; pruned after windowing to only include visible elements.
      elementRefs.set(id, backendDOMNodeId);
      const parts = [`[${id}]`, cap(role, FIELD_CAPS.role)];
      if (name) parts.push(cap(name, FIELD_CAPS.elementName));
      if (value) parts.push(`= ${cap(value, FIELD_CAPS.elementValue)}`);
      allLines.push({ text: parts.join(" "), elementId: id });
      continue;
    }

    // Other roles with content.
    if (name || value) {
      const text = name ? cap(name, FIELD_CAPS.elementName) : cap(value, FIELD_CAPS.elementValue);
      // Split long text.
      for (let i = 0; i < text.length; i += TEXT_PIECE_LEN) {
        allLines.push({ text: text.slice(i, i + TEXT_PIECE_LEN) });
      }
    }
  }

  const result = fitLines(refId, title, url, allLines, options);

  // Rebuild the used set from the FINAL content (after budget truncation).
  const finalUsedIds = new Set<number>();
  for (const cl of result.content) {
    if (cl.element_id != null) finalUsedIds.add(cl.element_id);
  }

  // Prune element refs to only those included in the final response.
  for (const [id] of elementRefs) {
    if (!finalUsedIds.has(id)) {
      elementRefs.delete(id);
    }
  }

  return result;
}
