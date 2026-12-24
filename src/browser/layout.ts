export interface Problem { problem: string; element?: string; selector?: string; box?: string; detail?: string }
export type Layout = {
  element?: string; box?: string; in_view?: boolean; styles?: Record<string, string>;
  page: { width: number; height: number; view: string };
  problems: Problem[]; shortened?: string[]; more_shortened?: number; hidden?: string[]; more_hidden?: number; more_problems?: number; frames_not_checked?: number;
};

function nameOf(element: Element): string {
  const text = (element.getAttribute("aria-label") ?? (element as HTMLElement).innerText ?? "").replace(/\s+/g, " ").trim();
  return `${element.tagName.toLowerCase()}${text ? ` "${text.length > 40 ? `${text.slice(0, 40)}…` : text}"` : ""}`;
}

function selectorOf(element: Element): string {
  const parts: string[] = [];
  let host: Element | null = null;
  for (let at: Element | null = element; at && at !== document.documentElement; at = at.parentElement) {
    host = (at.getRootNode() as ShadowRoot).host ?? null;
    const tag = at.tagName.toLowerCase();
    if (at.id && (at.getRootNode() as Document).querySelectorAll(`#${CSS.escape(at.id)}`).length === 1) {
      parts.unshift(`#${CSS.escape(at.id)}`);
      break;
    }
    const same = [...(at.parentNode as ParentNode | null)?.children ?? []].filter((other) => other.tagName === at!.tagName);
    parts.unshift(same.length > 1 ? `${tag}:nth-of-type(${same.indexOf(at) + 1})` : tag);
  }
  return `${host ? `${selectorOf(host)} ` : ""}${parts.join(" > ") || "html"}`;
}

function inspect({ nameOf, selectorOf }: Helpers, target?: Element): Layout {
  const MOST = 40;
  const SLACK = 1;
  const TINY = 4;
  const STYLES = ["display", "position", "z-index", "color", "background-color", "font-family", "font-size", "font-weight", "line-height", "text-align", "margin", "padding", "border", "border-radius", "opacity", "overflow", "transform", "pointer-events"];
  const CLICKABLE = "a[href],button,input:not([type=hidden]),select,textarea,summary,[role=button],[role=link],[role=checkbox],[role=tab],[role=menuitem],[role=switch],[onclick]";
  const root = document.documentElement;
  const parentOf = (element: Element): Element | null => element.assignedSlot ?? element.parentElement ?? (element.getRootNode() as ShadowRoot).host ?? null;
  const within = (inner: Element | null, outer: Element): boolean => {
    for (let at = inner; at; at = parentOf(at)) if (at === outer) return true;
    return false;
  };
  const all: Element[] = [];
  const collect = (from: ParentNode) => {
    for (const element of from.querySelectorAll("*")) {
      all.push(element);
      if (element.shadowRoot) collect(element.shadowRoot);
    }
  };
  const shown = (element: Element) => {
    const { width, height } = element.getBoundingClientRect();
    return width > 1 && height > 1 && element.checkVisibility({ opacityProperty: true, visibilityProperty: true });
  };
  const boxOf = (element: Element) => {
    const { x, y, width, height } = element.getBoundingClientRect();
    return `${Math.round(width)}x${Math.round(height)} at ${Math.round(x + scrollX)},${Math.round(y + scrollY)}`;
  };
  const problems: Problem[] = [];
  const report = (problem: string, element: Element, detail?: string) => problems.push({ problem, element: nameOf(element), selector: selectorOf(element), box: boxOf(element), ...(detail ? { detail } : {}) });
  const shortened: string[] = [];
  const hidden = new Set<string>();
  const cuts = (value: string) => value === "hidden" || value === "clip";
  const clippers = (element: Element) => {
    const found: Array<{ box: DOMRect; style: CSSStyleDeclaration; element: Element; x: boolean; y: boolean }> = [];
    let [x, y] = [true, true];
    let position = getComputedStyle(element).position;
    for (let at = parentOf(element); at && at !== document.body && at !== root && position !== "fixed"; at = parentOf(at)) {
      const style = getComputedStyle(at);
      if (style.display === "contents" || position === "absolute" && style.position === "static" && style.transform === "none") continue;
      position = style.position;
      if (x && cuts(style.overflowX) || y && cuts(style.overflowY)) found.push({ box: at.getBoundingClientRect(), style, element: at, x: x && cuts(style.overflowX), y: y && cuts(style.overflowY) });
      x &&= !["auto", "scroll"].includes(style.overflowX);
      y &&= !["auto", "scroll"].includes(style.overflowY);
    }
    return found;
  };
  const texts = (elements: Element[]) => {
    const found = new Map<Element, DOMRect[]>();
    for (const element of elements) {
      for (const node of element.childNodes) {
        if (node.nodeType !== Node.TEXT_NODE || node.textContent!.trim() === "") continue;
        let holder: Element | null = (node as Text).assignedSlot ?? element;
        while (holder && ["inline", "contents"].includes(getComputedStyle(holder).display)) holder = parentOf(holder);
        if (!holder || !shown(holder) || holder.clientWidth <= TINY || holder.clientHeight <= TINY) continue;
        const range = document.createRange();
        range.selectNodeContents(node);
        const boxes = found.get(holder) ?? [];
        for (const box of range.getClientRects()) if (box.width > 0 && box.height > 0) boxes.push(box);
        if (boxes.length > 0) found.set(holder, boxes);
      }
    }
    return found;
  };
  const isSlide = (element: Element, clipper: Element) => {
    for (let at: Element | null = element; at && at !== clipper; at = parentOf(at)) {
      const { tagName, className } = at;
      const own = at.getBoundingClientRect();
      const beside = (other: Element) => {
        const box = other.getBoundingClientRect();
        return box.width > TINY && box.top < own.bottom && box.bottom > own.top && (box.left >= own.right - SLACK || box.right <= own.left + SLACK);
      };
      if ([...at.parentElement?.children ?? []].some((other) => other !== at && other.tagName === tagName && other.className === className && beside(other))) return true;
    }
    return false;
  };

  const checkText = (element: Element, lines: DOMRect[]) => {
    let [left, right, top, bottom, line] = [Infinity, -Infinity, Infinity, -Infinity, Infinity];
    for (const box of lines) [left, right, top, bottom, line] = [Math.min(left, box.left), Math.max(right, box.right), Math.min(top, box.top), Math.max(bottom, box.bottom), Math.min(line, box.height)];
    const past = (box: DOMRect) => {
      const wide = Math.round(Math.max(right - box.right, box.left - left));
      const tall = Math.round(Math.max(bottom - box.bottom, box.top - top));
      return { wide, tall, tooWide: wide > SLACK, tooTall: tall > line / 3 };
    };
    const style = getComputedStyle(element);
    const own = { box: element.getBoundingClientRect(), style, element, x: cuts(style.overflowX), y: cuts(style.overflowY) };
    for (const clipper of [own, ...clippers(element)]) {
      const { box } = clipper;
      const outside = clipper.x && (box.width <= TINY || left >= box.right - SLACK || right <= box.left + SLACK) || clipper.y && (box.height <= TINY || top >= box.bottom - SLACK || bottom <= box.top + SLACK);
      if (outside) return void hidden.add(selectorOf(element));
      const { wide, tall, tooWide, tooTall } = past(box);
      const across = clipper.x && tooWide && (clipper === own || !isSlide(element, clipper.element));
      if (!across && !(clipper.y && tooTall)) continue;
      const meant = across ? clipper === own && clipper.style.textOverflow === "ellipsis" : clipper.style.getPropertyValue("-webkit-line-clamp") !== "none";
      if (meant) shortened.push(selectorOf(element));
      else report("text is cut off", element, `${across ? `${wide}px of its width` : `${tall}px of its height`} is hidden${clipper === own ? "" : ` by ${selectorOf(clipper.element)}`}`);
      return;
    }
    const { wide, tall, tooTall } = past(own.box);
    if (wide > line / 4 && style.overflowX === "visible" || tooTall && style.overflowY === "visible") report("text runs out of its box", element, wide > line / 4 ? `${wide}px too wide` : `${tall}px too tall`);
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
  const clipped = (element: Element) => {
    for (let at: Element | null = element; at; at = parentOf(at)) if (getComputedStyle(at).clipPath !== "none") return true;
    return false;
  };
  const coverOf = (element: Element): Element | null => {
    let { left, top, right, bottom } = [...element.getClientRects()].reduce((most, box) => box.width * box.height > most.width * most.height ? box : most);
    for (const { box, x, y } of clippers(element)) {
      if (x) [left, right] = [Math.max(left, box.left), Math.min(right, box.right)];
      if (y) [top, bottom] = [Math.max(top, box.top), Math.min(bottom, box.bottom)];
    }
    if (right - left <= SLACK || bottom - top <= SLACK) hidden.add(selectorOf(element));
    [left, top, right, bottom] = [Math.max(left, 0), Math.max(top, 0), Math.min(right, innerWidth), Math.min(bottom, innerHeight)];
    if (right - left <= SLACK || bottom - top <= SLACK) return null;
    const over = (across: number, down: number) => {
      const hit = hitAt(left + (right - left) * across, top + (bottom - top) * down);
      return !hit || within(hit, element) || (hit.closest("label") as HTMLLabelElement | null)?.control === element ? null : hit;
    };
    const middle = over(0.5, 0.5);
    if (middle && within(element, middle)) return clipped(element) ? null : middle;
    if (middle) return middle;
    const hides = (hit: Element) => {
      const box = hit.getBoundingClientRect();
      const [width, height] = [Math.min(right, box.right) - Math.max(left, box.left), Math.min(bottom, box.bottom) - Math.max(top, box.top)];
      return width > 0 && height > 0 && width * height > (right - left) * (bottom - top) * 0.4;
    };
    return [over(0.25, 0.25), over(0.75, 0.25), over(0.25, 0.75), over(0.75, 0.75)].find((hit) => hit !== null && !within(element, hit) && hides(hit)) ?? null;
  };
  let scrolled = false;
  const centre = (element: Element) => {
    scrolled = true;
    element.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
  };
  const bring = (element: Element) => {
    const { left, top, right, bottom } = element.getBoundingClientRect();
    let seen = left >= 0 && top >= 0 && right <= innerWidth && bottom <= innerHeight;
    for (let at = parentOf(element); seen && at && at !== document.body && at !== root; at = parentOf(at)) {
      if (at.scrollHeight <= at.clientHeight && at.scrollWidth <= at.clientWidth) continue;
      const box = at.getBoundingClientRect();
      seen = getComputedStyle(at).overflow === "visible" || left >= box.left && top >= box.top && right <= box.right && bottom <= box.bottom;
    }
    if (!seen) centre(element);
  };
  const settledCover = (element: Element) => {
    bring(element);
    if (!coverOf(element)) return null;
    centre(element);
    return coverOf(element);
  };

  const named = (list: "shortened" | "hidden", all: string[]) => all.length === 0 ? {} : { [list]: all.slice(0, MOST), ...(all.length > MOST ? { [`more_${list}`]: all.length - MOST } : {}) };
  const lists = () => ({ ...named("shortened", shortened), ...named("hidden", [...hidden]) });
  const start = [scrollX, scrollY];
  const moved = new Map<Element, [number, number]>();
  const remember = (element: Element) => {
    for (let at = parentOf(element); at; at = parentOf(at)) if (!moved.has(at) && (at.scrollWidth > at.clientWidth || at.scrollHeight > at.clientHeight)) moved.set(at, [at.scrollLeft, at.scrollTop]);
  };
  const putBack = () => {
    for (const [element, [left, top]] of moved) element.scrollTo({ left, top, behavior: "instant" });
    scrollTo({ left: start[0], top: start[1], behavior: "instant" });
    if (!scrolled) return;
    const settled = new Map([root, ...moved.keys()].map((element) => [element, [element.scrollLeft, element.scrollTop]]));
    const swallow = (event: Event) => {
      const element = event.target === document ? root : event.target as Element;
      const [left, top] = settled.get(element) ?? [];
      if (element.scrollLeft === left && element.scrollTop === top) event.stopImmediatePropagation();
    };
    for (const type of ["scroll", "scrollend"]) addEventListener(type, swallow, true);
    requestAnimationFrame(() => requestAnimationFrame(() => {
      for (const type of ["scroll", "scrollend"]) removeEventListener(type, swallow, true);
    }));
  };

  const page = { width: root.scrollWidth, height: root.scrollHeight, view: `${innerWidth}x${innerHeight}` };
  if (target) {
    const at = target.getBoundingClientRect();
    const style = getComputedStyle(target);
    const about = { element: nameOf(target), box: boxOf(target), in_view: at.bottom > 0 && at.right > 0 && at.top < innerHeight && at.left < innerWidth, styles: Object.fromEntries(STYLES.map((name) => [name, style.getPropertyValue(name)])), page };
    if (!shown(target)) problems.push({ problem: "not visible", detail: at.width <= 1 || at.height <= 1 ? "it has no size" : "hidden by its styles or an ancestor's" });
    else {
      remember(target);
      try {
        bring(target);
        all.push(target);
        if (target.shadowRoot) collect(target.shadowRoot);
        collect(target);
        for (const [element, lines] of texts(all.filter(shown))) checkText(element, lines);
        const cover = style.pointerEvents === "none" ? null : settledCover(target);
        if (cover) problems.push({ problem: "covered", detail: `by ${nameOf(cover)}, ${selectorOf(cover)}` });
        const box = target.getBoundingClientRect();
        if (box.right > root.clientWidth + SLACK || box.left < -SLACK) problems.push({ problem: "wider than the view", detail: `it spans ${Math.round(box.left)} to ${Math.round(box.right)} of ${root.clientWidth}px` });
      } finally {
        putBack();
      }
    }
    return { ...about, problems, ...lists() };
  }

  collect(document);
  const visible = all.filter((element) => !["SCRIPT", "STYLE", "HEAD", "BR"].includes(element.tagName) && shown(element));
  if (root.scrollWidth > root.clientWidth + SLACK && getComputedStyle(root).overflowX !== "hidden") {
    const leftward = getComputedStyle(root).direction === "rtl" || getComputedStyle(document.body).direction === "rtl";
    const past = (element: Element | null) => {
      if (element === null || element === root || element === document.body) return false;
      const { left, right } = element.getBoundingClientRect();
      return leftward ? left + scrollX < -SLACK : right + scrollX > root.clientWidth + SLACK;
    };
    const contained = (element: Element) => {
      for (let at = parentOf(element); at && at !== document.body && at !== root; at = parentOf(at)) if (getComputedStyle(at).overflowX !== "visible") return true;
      return false;
    };
    const causes = visible.filter((element) => past(element) && !past(parentOf(element)) && !contained(element));
    const by = `the page is ${root.scrollWidth}px wide in a ${root.clientWidth}px view`;
    if (causes.length === 0) problems.push({ problem: "the page scrolls sideways", detail: by });
    for (const element of causes) report("makes the page scroll sideways", element, by);
  }
  for (const [element, lines] of texts(visible)) checkText(element, lines);

  const modal = visible.filter((element) => element.matches("dialog:modal, [aria-modal=true]")).at(-1);
  const covered = new Map<Element, Element[]>();
  try {
    for (const element of visible) {
      if (!element.matches(CLICKABLE) || element.closest("[inert]") || getComputedStyle(element).pointerEvents === "none" || modal && !within(element, modal)) continue;
      remember(element);
      const cover = settledCover(element);
      if (!cover) continue;
      const under = covered.get(cover);
      if (under) under.push(element);
      else covered.set(cover, [element]);
    }
  } finally {
    putBack();
  }
  for (const [cover, under] of covered) report("covered, so it cannot be clicked", under[0], `by ${nameOf(cover)}, ${selectorOf(cover)}${under.length > 1 ? `, as are ${under.length - 1} more` : ""}`);

  const frames = all.filter((element) => element.tagName === "IFRAME" && shown(element)).length;
  return { page, problems: problems.slice(0, MOST), ...lists(), ...(problems.length > MOST ? { more_problems: problems.length - MOST } : {}), ...(frames ? { frames_not_checked: frames } : {}) };
}

export type Helpers = { nameOf(element: Element): string; selectorOf(element: Element): string };

export const inPage = (check: (helpers: never, target?: Element) => unknown, more = "") => `async (target) => {\n${nameOf}\n${selectorOf}\nreturn (${check})({ nameOf, selectorOf${more} }, target); }`;
export const layoutScript = inPage(inspect);

export function checked<T extends { problems: Problem[]; more_problems?: number }>(kind: string, result: T, strict: boolean): T {
  if (!strict || result.problems.length === 0) return result;
  const { problems, more_problems: more = 0 } = result;
  const lines = problems.slice(0, 5).map(({ problem, element, selector, detail }) => [selector ?? element, problem, detail].filter(Boolean).join(": "));
  throw new Error(`${problems.length + more} ${kind} problem${problems.length + more === 1 ? "" : "s"}. ${lines.join("; ")}`);
}
