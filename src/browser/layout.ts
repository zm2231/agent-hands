export interface Problem { problem: string; element?: string; selector?: string; box?: string; detail?: string }
export type Layout = {
  element?: string; box?: string; in_view?: boolean; styles?: Record<string, string>;
  page: { width: number; height: number; view: string };
  problems: Problem[]; shortened?: string[]; more_problems?: number; frames_not_checked?: number;
};

function inspect(target?: Element): Layout {
  const MOST = 40;
  const SLACK = 1;
  const TINY = 4;
  const STYLES = ["display", "position", "z-index", "color", "background-color", "font-family", "font-size", "font-weight", "line-height", "text-align", "margin", "padding", "border", "border-radius", "opacity", "overflow", "transform"];
  const CLICKABLE = "a[href],button,input:not([type=hidden]),select,textarea,summary,[role=button],[role=link],[role=checkbox],[role=tab],[role=menuitem],[role=switch],[onclick]";
  const root = document.documentElement;
  const parentOf = (element: Element): Element | null => element.assignedSlot ?? element.parentElement ?? (element.getRootNode() as ShadowRoot).host ?? null;
  const within = (inner: Element | null, outer: Element): boolean => {
    for (let at = inner; at; at = parentOf(at)) if (at === outer) return true;
    return false;
  };
  const all: Element[] = [];
  const collect = (from: Document | ShadowRoot) => {
    for (const element of from.querySelectorAll("*")) {
      all.push(element);
      if (element.shadowRoot) collect(element.shadowRoot);
    }
  };
  const shown = (element: Element) => {
    const { width, height } = element.getBoundingClientRect();
    return width > 1 && height > 1 && element.checkVisibility({ opacityProperty: true, visibilityProperty: true });
  };
  const words = (element: Element) => {
    const text = (element.getAttribute("aria-label") ?? (element as HTMLElement).innerText ?? "").replace(/\s+/g, " ").trim();
    return text.length > 40 ? `${text.slice(0, 40)}…` : text;
  };
  const nameOf = (element: Element) => `${element.tagName.toLowerCase()}${words(element) ? ` "${words(element)}"` : ""}`;
  const selectorOf = (element: Element): string => {
    const parts: string[] = [];
    for (let at: Element | null = element; at && at !== root; at = at.parentElement) {
      const tag = at.tagName.toLowerCase();
      if (at.id && (at.getRootNode() as Document).querySelectorAll(`#${CSS.escape(at.id)}`).length === 1) {
        parts.unshift(`#${CSS.escape(at.id)}`);
        break;
      }
      const same = at.parentElement ? [...at.parentElement.children].filter((other) => other.tagName === at!.tagName) : [];
      parts.unshift(same.length > 1 ? `${tag}:nth-of-type(${same.indexOf(at) + 1})` : tag);
    }
    return parts.join(" > ");
  };
  const boxOf = (element: Element) => {
    const { x, y, width, height } = element.getBoundingClientRect();
    return `${Math.round(width)}x${Math.round(height)} at ${Math.round(x + scrollX)},${Math.round(y + scrollY)}`;
  };
  const problems: Problem[] = [];
  const report = (problem: string, element: Element, detail?: string) => problems.push({ problem, element: nameOf(element), selector: selectorOf(element), box: boxOf(element), ...(detail ? { detail } : {}) });
  const shortened: string[] = [];
  const textBox = (element: Element) => {
    const boxes: DOMRect[] = [];
    for (const node of element.childNodes) {
      if (node.nodeType !== Node.TEXT_NODE || node.textContent!.trim() === "") continue;
      let holder: Element | null = (node as Text).assignedSlot;
      while (holder && getComputedStyle(holder).display === "contents") holder = parentOf(holder);
      if (holder && (!shown(holder) || holder.clientWidth <= TINY || holder.clientHeight <= TINY)) continue;
      const range = document.createRange();
      range.selectNodeContents(node);
      boxes.push(...[...range.getClientRects()].filter(({ width, height }) => width > 0 && height > 0));
    }
    return boxes.length === 0 ? undefined : { left: Math.min(...boxes.map((box) => box.left)), right: Math.max(...boxes.map((box) => box.right)), bottom: Math.max(...boxes.map((box) => box.bottom)), line: Math.min(...boxes.map((box) => box.height)) };
  };

  const checkText = (element: Element) => {
    if (element.clientWidth <= TINY || element.clientHeight <= TINY) return;
    const text = textBox(element);
    if (!text) return;
    const style = getComputedStyle(element);
    const box = element.getBoundingClientRect();
    const wide = Math.round(Math.max(text.right - box.right, box.left - text.left));
    const tall = Math.round(text.bottom - box.bottom);
    const cuts = (value: string) => value === "hidden" || value === "clip";
    const [tooWide, tooTall] = [wide > SLACK, tall > text.line / 3];
    if (tooWide && cuts(style.overflowX) || tooTall && cuts(style.overflowY)) {
      const meant = tooWide ? style.textOverflow === "ellipsis" : style.getPropertyValue("-webkit-line-clamp") !== "none";
      if (meant) shortened.push(selectorOf(element));
      else report("text is cut off", element, tooWide ? `${wide}px of its width is hidden` : `${tall}px of its height is hidden`);
    } else if (tooWide && style.overflowX === "visible" || tooTall && style.overflowY === "visible") {
      report("text runs out of its box", element, tooWide ? `${wide}px too wide` : `${tall}px too tall`);
    }
  };

  const hitAt = (x: number, y: number): Element | null => {
    let hit = document.elementFromPoint(x, y);
    while (hit?.shadowRoot) {
      const inner = hit.shadowRoot.elementFromPoint(x, y);
      if (!inner || inner === hit) break;
      hit = inner;
    }
    return hit;
  };
  const coverOf = (element: Element): Element | null => {
    const { left, top, right, bottom } = element.getBoundingClientRect();
    const [x, y] = [(Math.max(left, 0) + Math.min(right, innerWidth)) / 2, (Math.max(top, 0) + Math.min(bottom, innerHeight)) / 2];
    const hit = hitAt(x, y);
    if (!hit || within(hit, element) || within(element, hit)) return null;
    const label = hit.closest("label");
    return label && label.control === element ? null : hit;
  };
  const bring = (element: Element) => {
    const { left, top, right, bottom } = element.getBoundingClientRect();
    let seen = left >= 0 && top >= 0 && right <= innerWidth && bottom <= innerHeight;
    for (let at = parentOf(element); seen && at && at !== document.body && at !== root; at = parentOf(at)) {
      if (at.scrollHeight <= at.clientHeight && at.scrollWidth <= at.clientWidth) continue;
      const box = at.getBoundingClientRect();
      seen = getComputedStyle(at).overflow === "visible" || left >= box.left && top >= box.top && right <= box.right && bottom <= box.bottom;
    }
    if (!seen) element.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
  };

  const page = { width: root.scrollWidth, height: root.scrollHeight, view: `${innerWidth}x${innerHeight}` };
  if (target) {
    bring(target);
    const box = target.getBoundingClientRect();
    const style = getComputedStyle(target);
    if (!shown(target)) problems.push({ problem: "not visible", detail: box.width <= 1 || box.height <= 1 ? "it has no size" : "hidden by its styles or an ancestor's" });
    else {
      checkText(target);
      const cover = coverOf(target);
      if (cover) problems.push({ problem: "covered", detail: `by ${nameOf(cover)}, ${selectorOf(cover)}` });
      if (box.right > root.clientWidth + SLACK || box.left < -SLACK) problems.push({ problem: "wider than the view", detail: `it spans ${Math.round(box.left)} to ${Math.round(box.right)} of ${root.clientWidth}px` });
    }
    const inView = box.bottom > 0 && box.right > 0 && box.top < innerHeight && box.left < innerWidth;
    return { element: nameOf(target), box: boxOf(target), in_view: inView, styles: Object.fromEntries(STYLES.map((name) => [name, style.getPropertyValue(name)])), page, problems, ...(shortened.length ? { shortened } : {}) };
  }

  collect(document);
  const visible = all.filter((element) => !["SCRIPT", "STYLE", "HEAD", "BR"].includes(element.tagName) && shown(element));
  if (root.scrollWidth > root.clientWidth + SLACK && getComputedStyle(root).overflowX !== "hidden") {
    const past = (element: Element | null) => element !== null && element !== root && element !== document.body && element.getBoundingClientRect().right + scrollX > root.clientWidth + SLACK;
    const contained = (element: Element) => {
      for (let at = parentOf(element); at && at !== document.body && at !== root; at = parentOf(at)) if (getComputedStyle(at).overflowX !== "visible") return true;
      return false;
    };
    const causes = visible.filter((element) => past(element) && !past(parentOf(element)) && !contained(element));
    const by = `the page is ${root.scrollWidth}px wide in a ${root.clientWidth}px view`;
    if (causes.length === 0) problems.push({ problem: "the page scrolls sideways", detail: by });
    for (const element of causes) report("makes the page scroll sideways", element, by);
  }
  visible.forEach(checkText);

  const start = [scrollX, scrollY];
  const moved = new Map<Element, [number, number]>();
  const covered = new Map<Element, Element[]>();
  for (const element of visible.filter((one) => one.matches(CLICKABLE) && getComputedStyle(one).pointerEvents !== "none")) {
    for (let at = parentOf(element); at; at = parentOf(at)) if (!moved.has(at) && (at.scrollWidth > at.clientWidth || at.scrollHeight > at.clientHeight)) moved.set(at, [at.scrollLeft, at.scrollTop]);
    bring(element);
    const cover = coverOf(element);
    if (cover) covered.set(cover, [...covered.get(cover) ?? [], element]);
  }
  for (const [element, [left, top]] of moved) element.scrollTo({ left, top, behavior: "instant" });
  scrollTo({ left: start[0], top: start[1], behavior: "instant" });
  for (const [cover, under] of covered) report("covered, so it cannot be clicked", under[0], `by ${nameOf(cover)}, ${selectorOf(cover)}${under.length > 1 ? `, as are ${under.length - 1} more` : ""}`);

  const frames = all.filter((element) => element.tagName === "IFRAME" && shown(element)).length;
  return { page, problems: problems.slice(0, MOST), ...(shortened.length ? { shortened: shortened.slice(0, MOST) } : {}), ...(problems.length > MOST ? { more_problems: problems.length - MOST } : {}), ...(frames ? { frames_not_checked: frames } : {}) };
}

export const layoutScript = String(inspect);

export function checkedLayout(layout: Layout, strict: boolean): Layout {
  if (!strict || layout.problems.length === 0) return layout;
  const { problems, more_problems: more = 0 } = layout;
  const lines = problems.slice(0, 5).map(({ problem, element, selector, detail }) => [selector ?? element, problem, detail].filter(Boolean).join(": "));
  throw new Error(`${problems.length + more} layout problem${problems.length + more === 1 ? "" : "s"}. ${lines.join("; ")}`);
}
