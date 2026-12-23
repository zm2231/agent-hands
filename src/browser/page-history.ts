import { randomBytes } from "node:crypto";

export interface PageLine {
  text: string;
  elementId?: number;
  /** What two reads are compared by, when that is not the text shown. */
  compare?: string;
}

export interface PageRead {
  title: string;
  url: string;
  lines: PageLine[];
}

export interface Change {
  sign: "+" | "-" | "@";
  line: PageLine;
  at: number;
}

const KEPT = 5;
const MOST_CHANGES = 1_000;

const compared = (line: PageLine) => `${line.elementId ?? ""}\n${line.compare ?? line.text}`;

export class PageHistory {
  private readonly reads: Array<{ revision: string; lines: PageLine[] }> = [];

  add(lines: PageLine[]): string {
    const last = this.reads.at(-1);
    if (last && last.lines.length === lines.length && last.lines.every((line, i) => compared(line) === compared(lines[i]))) return last.revision;
    const revision = randomBytes(4).toString("hex");
    this.reads.push({ revision, lines });
    if (this.reads.length > KEPT) this.reads.shift();
    return revision;
  }

  get(revision: string): PageLine[] | undefined {
    return this.reads.find((read) => read.revision === revision)?.lines;
  }

  get latest(): string | undefined {
    return this.reads.at(-1)?.revision;
  }
}

// Lines removed and added, each group after an "@" with its line number in the
// new page. Undefined when so much changed that the page itself says it better.
export function changesBetween(before: PageLine[], after: PageLine[]): Change[] | undefined {
  let start = 0;
  while (start < before.length && start < after.length && compared(before[start]) === compared(after[start])) start++;
  let endBefore = before.length;
  let endAfter = after.length;
  while (endBefore > start && endAfter > start && compared(before[endBefore - 1]) === compared(after[endAfter - 1])) {
    endBefore--;
    endAfter--;
  }
  const edits = shortestEdit(before.slice(start, endBefore).map(compared), after.slice(start, endAfter).map(compared));
  if (!edits || (edits.length > 0 && edits.length >= after.length)) return undefined;

  const changes: Change[] = [];
  let expected = { x: -1, y: -1 };
  for (const { x, y, added } of edits) {
    const at = start + y + 1;
    if (x !== expected.x || y !== expected.y) changes.push({ sign: "@", line: { text: `line ${at}` }, at });
    changes.push(added ? { sign: "+", line: after[start + y], at } : { sign: "-", line: before[start + x], at });
    expected = added ? { x, y: y + 1 } : { x: x + 1, y };
  }
  return changes;
}

interface Edit { x: number; y: number; added: boolean }

// Myers' shortest edit script, given up past MOST_CHANGES.
function shortestEdit(a: string[], b: string[]): Edit[] | undefined {
  const most = Math.min(a.length + b.length, MOST_CHANGES);
  const reach = new Map<number, number>([[1, 0]]);
  const steps: Array<Map<number, number>> = [];
  for (let d = 0; d <= most; d++) {
    const step = new Map<number, number>();
    steps.push(step);
    for (let k = -d; k <= d; k += 2) {
      const down = k === -d || (k !== d && reach.get(k - 1)! < reach.get(k + 1)!);
      let x = down ? reach.get(k + 1)! : reach.get(k - 1)! + 1;
      while (x < a.length && x - k < b.length && a[x] === b[x - k]) x++;
      reach.set(k, x);
      step.set(k, x);
      if (x >= a.length && x - k >= b.length) return walkBack(steps, a.length, b.length);
    }
  }
  return undefined;
}

function walkBack(steps: Array<Map<number, number>>, x: number, y: number): Edit[] {
  const edits: Edit[] = [];
  for (let d = steps.length - 1; d > 0; d--) {
    const before = steps[d - 1];
    const k = x - y;
    const added = k === -d || (k !== d && before.get(k - 1)! < before.get(k + 1)!);
    x = before.get(added ? k + 1 : k - 1)!;
    y = x - (added ? k + 1 : k - 1);
    edits.push({ x, y, added });
  }
  return edits.reverse();
}
