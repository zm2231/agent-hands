// Snapshot: structured, bounded page view from the accessibility tree.

import { cut, cutIndex } from "../kernel/cut.js";
import type { CDPClient } from "./cdp/types.js";
import { currentDocument, type ElementRefs } from "./element-refs.js";
import { changesBetween, PageHistory, type PageLine, type PageRead } from "./page-history.js";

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

// Roles that sit inside a line of text rather than start a new one.
const INLINE_ROLES = new Set(["strong", "emphasis", "superscript", "subscript", "code", "mark", "insertion", "deletion", "abbr", "time", "LabelText"]);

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
  status?: number;
  settled?: false;
  opened?: Array<{ ref_id: string; url: string }>;
  opened_more?: number;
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

const RESERVED_LINE = /^\s*(\[\d+\]|(ref_id|title|url|status|revision|result|settled|opened|opened_more|changes|pattern|lines|next_lineno):)/i;

const CHANGE_MARKER = /^(?:[+-](?=\s|$)|@ line \d)/;

// Page text that looks like an element or header line is escaped so a page cannot forge one.
function escapeLine(raw: string, elementId?: number): string {
  const text = oneLine(raw);
  return elementId == null && RESERVED_LINE.test(text) ? `\\${text.trimStart()}` : text;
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
  landed?: Pick<SnapshotResult, "status" | "settled" | "opened" | "opened_more" | "revision" | "result" | "changes">;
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

interface AXNode {
  nodeId?: string;
  parentId?: string;
  childIds?: string[];
  ignored?: boolean;
  role?: { value?: unknown };
  name?: { value?: unknown };
  value?: { value?: unknown };
  backendDOMNodeId?: number;
}

interface Placed {
  node: AXNode;
  /** The element whose line of text this belongs to. */
  block?: AXNode;
  parent?: Placed;
  /** The link, field or heading around this node already shows all the text in it. */
  alreadyShown: boolean;
  /** Its name is only the text inside it, which follows line by line. */
  repeatsContents: boolean;
}

const squeezed = (text: unknown) => String(text ?? "").replace(/\s+/g, "");

// Chrome lists the tree level by level, which separates text from what it describes.
function inPageOrder(nodes: AXNode[]): Placed[] {
  const byId = new Map(nodes.map((node) => [node.nodeId, node]));
  // Chrome gives bold text and a plain div the same role; only the first has loose text next to it.
  const besideText = (parent?: AXNode) => (parent?.childIds ?? []).some((id) => {
    const sibling = byId.get(id);
    return sibling?.role?.value === "StaticText" && squeezed(sibling.name?.value) !== "";
  });
  const texts = new Map<AXNode, string>();
  const placed: Placed[] = [];
  const pending: Placed[] = nodes.filter((node) => !node.parentId || !byId.has(node.parentId)).reverse()
    .map((node) => ({ node, alreadyShown: false, repeatsContents: false }));
  while (pending.length > 0) {
    const at = pending.pop()!;
    placed.push(at);
    const role = String(at.node.role?.value ?? "");
    const inline = at.node.ignored || INLINE_ROLES.has(role) || (role === "generic" && besideText(byId.get(at.node.parentId)));
    const inside = { block: inline ? at.block : at.node, parent: at, alreadyShown: false, repeatsContents: false };
    for (const id of [...(at.node.childIds ?? [])].reverse()) {
      const child = byId.get(id);
      if (child) pending.push({ node: child, ...inside });
    }
  }
  for (const at of [...placed].reverse()) {
    const role = String(at.node.role?.value ?? "");
    if (role === "InlineTextBox") continue;
    const inside = (at.node.childIds ?? []).map((id) => texts.get(byId.get(id)!) ?? "").join("");
    texts.set(at.node, role === "StaticText" ? squeezed(at.node.name?.value) : inside || squeezed(at.node.name?.value));
    at.repeatsContents = inside !== "" && inside === squeezed(at.node.name?.value);
    const shows = (text: unknown, max: number) => inside === squeezed(text) && String(text ?? "").length <= max;
    at.alreadyShown = (role === "heading" || INTERACTIVE_ROLES.has(role))
      && (shows(at.node.name?.value, FIELD_CAPS.elementName) || shows(at.node.value?.value, FIELD_CAPS.elementValue));
  }
  for (const at of placed) {
    const role = String(at.node.role?.value ?? "");
    if (role !== "heading" && !INTERACTIVE_ROLES.has(role)) at.alreadyShown = at.parent?.alreadyShown ?? false;
  }
  return placed;
}

export async function takeSnapshot(
  cdp: CDPClient,
  sessionId: string,
  refId: string,
  elementRefs: ElementRefs,
  options: ReadOptions = {}
): Promise<SnapshotResult> {
  return showPage(refId, await readPage(cdp, sessionId, elementRefs), options);
}

function asPageText({ text, compare }: PageLine): PageLine[] {
  const pieces = wrapAtSpaces(text.trim());
  return pieces.map(({ piece, whole }, i) => cutLine(piece.replace(CHANGE_MARKER, "\\$&"), i === pieces.length - 1 ? compare ?? whole : whole));
}

function wrapAtSpaces(text: string): Array<{ piece: string; whole: string }> {
  const pieces: Array<{ piece: string; whole: string }> = [];
  let rest = text;
  while (rest.length > TEXT_PIECE_LEN) {
    const space = rest.slice(0, TEXT_PIECE_LEN + 1).search(/\s\S*$/);
    const end = space > 0 ? space : cutIndex(rest, TEXT_PIECE_LEN);
    const next = space > 0 ? end + 1 : end;
    pieces.push({ piece: rest.slice(0, end), whole: rest.slice(0, next) });
    rest = rest.slice(next);
  }
  return [...pieces, { piece: rest, whole: rest }];
}

function cutLine(text: string, whole: string): PageLine {
  return whole === text ? { text } : { text, compare: whole };
}

export async function readPage(cdp: CDPClient, sessionId: string, elementRefs: ElementRefs): Promise<PageRead> {
  elementRefs.enter(await currentDocument(cdp, sessionId));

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
      title = cut(oneLine(String(value.title ?? "")), FIELD_CAPS.title);
      url = cut(oneLine(String(value.url ?? "")), FIELD_CAPS.url);
    }
  } catch {
    // Non-fatal.
  }

  // Get accessibility tree.
  const axResult = await cdp.send("Accessibility.getFullAXTree", {}, sessionId);
  const nodes = inPageOrder((axResult.nodes as AXNode[]) ?? []);

  // Build lines from the tree.
  const allLines: PageLine[] = [];

  let textBlock: AXNode | undefined;
  for (const { node, block, alreadyShown, repeatsContents } of nodes) {
    const role = String(node.role?.value ?? "");
    const name = String(node.name?.value ?? "");
    const value = String(node.value?.value ?? "");
    const backendDOMNodeId = node.backendDOMNodeId as number | undefined;

    if (SKIP_ROLES.has(role)) continue;
    if (!name.trim() && !value.trim() && role !== "heading" && role !== "image") {
      const prev = allLines.at(-1);
      if (role === "StaticText" && (name || value) && !alreadyShown && prev && block && textBlock === block && !/\s$/.test(prev.text)) prev.text += " ";
      continue;
    }

    if (role === "StaticText") {
      // Coalesce into previous text.
      const text = name || value;
      if (text && !alreadyShown) {
        const prev = allLines.at(-1);
        if (prev && block && textBlock === block) {
          prev.text += text;
          continue;
        }
        allLines.push({ text });
        textBlock = block;
      }
      continue;
    }

    textBlock = undefined;

    if (role === "heading") {
      allLines.push(cutLine(`## ${cut(name, FIELD_CAPS.elementName)}`, `## ${name}`));
      continue;
    }

    if (role === "image") {
      allLines.push(cutLine(`[image: ${cut(name || "unnamed", FIELD_CAPS.elementName)}]`, `[image: ${name || "unnamed"}]`));
      continue;
    }

    if (INTERACTIVE_ROLES.has(role) && backendDOMNodeId != null) {
      const id = elementRefs.idFor(backendDOMNodeId);
      const parts = [`[${id}]`, cut(role, FIELD_CAPS.role)];
      if (name) parts.push(cut(name, FIELD_CAPS.elementName));
      if (value) parts.push(`= ${cut(value, FIELD_CAPS.elementValue)}`);
      const text = parts.join(" ");
      const whole = [`[${id}]`, role, ...(name ? [name] : []), ...(value ? [`= ${value}`] : [])].join(" ");
      allLines.push({ ...cutLine(text, whole), elementId: id });
      continue;
    }

    // Other roles with content.
    if ((name || value) && !repeatsContents) {
      const text = name ? cut(name, FIELD_CAPS.elementName) : cut(value, FIELD_CAPS.elementValue);
      allLines.push(cutLine(text, name || value));
    }
  }

  return { title, url, lines: allLines.flatMap((line) => line.elementId == null ? asPageText(line) : [line]) };
}
