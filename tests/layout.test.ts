import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { HeadlessBrowsers } from "../src/browser/headless.js";
import type { Layout } from "../src/browser/layout.js";

const CLEAN = `<!doctype html><title>Shop</title><style>body { margin: 20px; font: 16px/1.5 sans-serif } .sr { position: absolute; width: 1px; height: 1px; overflow: hidden } .list { height: 100px; overflow: auto } .card { padding: 10px; width: 300px } label { position: relative } label input { position: absolute; opacity: 0 }</style>
<h1>Shop</h1><span class=sr>Skip to the content of the page</span><p class=card>A paragraph that wraps over a few lines, because its card is narrow.</p><button><b>Buy</b></button><a href="#x">More</a>
<label for=c>Gift<input id=c type=checkbox></label><div class=list>${"<p><button>Row</button></p>".repeat(20)}</div><div style="height: 2000px"></div><button id=low>Low</button>`;
const FAULTS: Array<[string, string, string]> = [
  ["makes the page scroll sideways", "#wide", "<div id=wide style='width: 3000px; height: 20px; background: red'></div>"],
  ["text is cut off", "#cut", "<div id=cut style='width: 80px; white-space: nowrap; overflow: hidden'>A title that is far too long</div>"],
  ["text is cut off", "#short", "<div id=short style='width: 200px; height: 20px; overflow: hidden'>Several lines of text in a box that has room for only one of them</div>"],
  ["text runs out of its box", "#spill", "<div id=spill style='width: 60px'>Donaudampfschifffahrtsgesellschaft</div>"],
  ["text runs out of its box", "#tall", "<div id=tall style='width: 200px; height: 24px; margin-bottom: 200px'>Several lines of text in a box that has room for only one of them, so they go on below it</div>"],
  ["text is cut off", "#outer", "<div id=outer style='width: 80px; white-space: nowrap; overflow: hidden'><span>A title that is far too long</span></div>"],
  ["text is cut off", "#inner", "<div style='height: 30px; overflow: hidden'><div><p id=inner style='margin: 0; width: 200px'>Several lines of text in a box that has room for only one of them</p></div></div>"],
  ["text is cut off", "#raised", "<div style='width: 300px; height: 40px; overflow: hidden'><p id=raised style='margin: -12px 0 0'>Its top half is gone</p></div>"],
  ["text is cut off", "#word", "<div style='width: 60px; overflow: hidden'><p id=word>Donaudampfschifffahrtsgesellschaft</p><p>Short</p></div>"],
  ["covered, so it cannot be clicked", "#half", "<div style='position: relative; height: 40px'><button id=half style='width: 200px'>Pay</button><div style='position: absolute; left: 110px; top: 0; width: 100px; height: 40px'></div></div>"],
  ["covered, so it cannot be clicked", "#veil", "<style>.veil { position: relative; height: 40px } .veil::after { content: ''; position: absolute; inset: 0 }</style><div class=veil><button id=veil>Pay</button></div>"],
  ["covered, so it cannot be clicked", "#pay", "<div style='position: relative; height: 40px'><button id=pay>Pay</button><div id=over style='position: absolute; inset: 0'></div></div>"],
];

describe("the layout check", { timeout: 60_000 }, () => {
  const browsers = new HeadlessBrowsers();
  const dir = mkdtempSync(join(tmpdir(), "ah-layout-"));
  afterAll(async () => {
    await browsers.closeAll();
    rmSync(dir, { recursive: true, force: true });
  });
  let pages = 0;
  let read: (expression: string) => Promise<string>;
  const open = async (html: string) => {
    const file = join(dir, `${pages++}.html`);
    writeFileSync(file, html);
    let refId = "";
    await browsers.batch({ name: "layout", fields: { url: `file://${file}` } }, async (ref) => { refId = ref; });
    read = async (expression) => (await browsers.run("evaluate", refId, { expression }) as unknown as { value: string }).value;
    return (fields = {}) => browsers.run("layout", refId, fields) as unknown as Promise<Layout>;
  };

  it("reports nothing on a clean page, and passes when strict", async () => {
    const layout = await open(CLEAN);
    expect((await layout({ strict: true })).problems).toEqual([]);
  });

  it.each(FAULTS)("finds only the planted fault: %s (%s)", async (problem, selector, html) => {
    const layout = await open(`${CLEAN}${html}`);
    expect((await layout()).problems).toMatchObject([{ problem, selector }]);
    await expect(layout({ strict: true })).rejects.toThrow(`1 layout problem. ${selector}: ${problem}`);
  });

  it("measures one element, and says what covers it", async () => {
    const layout = await open(`${CLEAN}${FAULTS.at(-1)![2]}`);
    expect(await layout({ selector: "h1" })).toMatchObject({ element: 'h1 "Shop"', in_view: true, styles: { "font-size": "32px", display: "block" }, problems: [] });
    expect(await layout({ selector: "#pay" })).toMatchObject({ problems: [{ problem: "covered", detail: "by div, #over" }] });
    expect(await layout({ selector: "#low" })).toMatchObject({ in_view: false, problems: [] });
  });

  it("puts the page back before the page can notice it moved", async () => {
    const layout = await open(`${CLEAN}<script>window.seen = []; addEventListener("scroll", () => seen.push(scrollY)); document.querySelector(".list").addEventListener("scroll", (event) => seen.push(event.target.scrollTop)); new IntersectionObserver((entries) => entries.forEach((entry) => entry.isIntersecting && seen.push("low"))).observe(low); for (const type of ["scroll", "scrollend"]) document.addEventListener(type, () => seen.push(type), true)</script>`);
    await layout();
    await layout({ selector: "#low" });
    const moved = await read(`new Promise((done) => setTimeout(() => done(JSON.stringify([scrollY, document.querySelector(".list").scrollTop, ...seen.filter(Boolean)])), 300))`);
    expect(JSON.parse(moved)).toEqual([0, 0]);
    await layout();
    expect(await read(`new Promise((done) => { seen.length = 0; scrollTo(0, 70); setTimeout(() => done(String(seen.includes("scroll"))), 300); })`)).toBe("true");
    const after = await read(`new Promise((done) => { scrollTo(0, 50); setTimeout(() => done(String(seen.includes("scroll"))), 300); })`);
    expect(after).toBe("true");
  });

  it.each([
    ["an open dialog over the page", `<dialog id=ask><button>Yes</button></dialog><script>ask.showModal()</script>`],
    ["a closed accordion", `<div style="height: 0; overflow: hidden"><p>Hidden <a href="#y">answer</a></p></div>`],
    ["a carousel", `<div style="width: 300px; overflow: hidden"><div style="display: flex">${"<div class=slide style='flex: 0 0 200px'><p>A slide with a few words of text on it</p></div>".repeat(4)}</div></div>`],
    ["a link over two lines", `<p style="width: 220px">Read more in the terms <a href="#t">and also in the privacy policy</a></p>`],
    ["a link that is clipped away", `<p><a href="#d" style="position: absolute; width: 20px; height: 20px; clip-path: inset(0 0 99.9% 99.9%)" aria-label="Item 8"></a></p>`],
    ["a small label on a button", `<div style="position: relative"><button style="width: 180px; height: 30px">Play</button><span style="position: absolute; left: 125px; top: 3px; width: 45px; height: 24px">2:07</span></div>`],
    ["a button that starts under a sticky header", `<style>body { margin-top: 0 } header { position: sticky; top: 0; height: 60px; background: white; z-index: 1 }</style><script>document.body.prepend(Object.assign(document.createElement("header"), { textContent: "Shop" })); scrollTo(0, 60)</script>`],
    ["a right-to-left page", `<script>document.documentElement.dir = "rtl"</script>`],
  ])("reports nothing for %s", async (_, html) => {
    const layout = await open(`${CLEAN}${html}`);
    expect((await layout()).problems).toEqual([]);
  });

  it("lists text a design shortens with …, without calling it a problem", async () => {
    const layout = await open(`${CLEAN}<div id=one style="width: 80px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis">A title that is far too long</div><div id=two style="width: 90px; display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; overflow: hidden">A text that goes on for more than the two lines it gets</div><button style="position: relative; width: 60px">Go<i style="position: absolute; left: 80px">!</i></button>`);
    expect(await layout({ strict: true })).toMatchObject({ problems: [], shortened: ["#one", "#two"] });
  });

  it("names text and controls that are hidden entirely, without calling them a problem", async () => {
    const layout = await open(`${CLEAN}<div style="height: 20px; overflow: hidden"><div style="height: 40px"></div><p id=gone>Gone</p><button id=lost>Lost</button></div>`);
    const { problems, hidden } = await layout();
    expect(problems).toEqual([]);
    expect(hidden).toEqual(expect.arrayContaining(["#gone", "#lost"]));
    const many = await open(`${CLEAN}<div style="height: 0; overflow: hidden">${"<p>Gone</p>".repeat(50)}</div>`);
    expect(await many()).toMatchObject({ problems: [], more_hidden: 10 });
  });

  it("reports text that shows entirely outside its box", async () => {
    const layout = await open(`${CLEAN}<div id=below style="height: 20px; width: 200px; padding-top: 0; margin-bottom: 60px"><span style="position: relative; top: 40px">Below</span></div>`);
    expect(await layout()).toMatchObject({ problems: [{ problem: "text runs out of its box", selector: "#below" }] });
  });

  it("looks inside web components, and counts a dialog's cover once", async () => {
    const layout = await open(`${CLEAN}<my-card></my-card><div id=shade style="position: fixed; inset: 0"></div><script>document.querySelector("my-card").attachShadow({ mode: "open" }).innerHTML = "<div>Fine</div><div style='width: 60px'>Donaudampfschifffahrtsgesellschaft</div>"</script>`);
    const { problems } = await layout();
    expect(problems.map(({ problem }) => problem)).toEqual(["text runs out of its box", "covered, so it cannot be clicked"]);
    expect((await layout({ selector: "my-card" })).problems).toMatchObject([{ problem: "text runs out of its box" }, { problem: "covered" }]);
    expect((await layout({ selector: problems[0].selector })).element).toContain("Donau");
    expect(problems[0].selector).toBe("body > my-card div:nth-of-type(2)");
    expect(problems[1].detail).toMatch(/^by div, #shade, as are 2\d more$/);
  });
});
