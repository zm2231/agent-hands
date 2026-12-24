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
  const open = async (html: string) => {
    const file = join(dir, `${pages++}.html`);
    writeFileSync(file, html);
    let refId = "";
    await browsers.batch({ name: "layout", fields: { url: `file://${file}` } }, async (ref) => { refId = ref; });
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
    const layout = await open(`${CLEAN}${FAULTS[5][2]}`);
    expect(await layout({ selector: "h1" })).toMatchObject({ element: 'h1 "Shop"', in_view: true, styles: { "font-size": "32px", display: "block" }, problems: [] });
    expect(await layout({ selector: "#pay" })).toMatchObject({ problems: [{ problem: "covered", detail: "by div, #over" }] });
    expect(await layout({ selector: "#low" })).toMatchObject({ in_view: true, problems: [] });
  });

  it("lists text a design shortens with …, without calling it a problem", async () => {
    const layout = await open(`${CLEAN}<div id=one style="width: 80px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis">A title that is far too long</div><div id=two style="width: 90px; display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; overflow: hidden">A text that goes on for more than the two lines it gets</div><button style="position: relative; width: 60px">Go<i style="position: absolute; left: 80px">!</i></button>`);
    expect(await layout({ strict: true })).toMatchObject({ problems: [], shortened: ["#one", "#two"] });
  });

  it("looks inside web components, and counts a dialog's cover once", async () => {
    const layout = await open(`${CLEAN}<my-card></my-card><div id=shade style="position: fixed; inset: 0"></div><script>document.querySelector("my-card").attachShadow({ mode: "open" }).innerHTML = "<div style='width: 60px'>Donaudampfschifffahrtsgesellschaft</div>"</script>`);
    const { problems } = await layout();
    expect(problems.map(({ problem }) => problem)).toEqual(["text runs out of its box", "covered, so it cannot be clicked"]);
    expect(problems[1].detail).toMatch(/^by div, #shade, as are 2\d more$/);
  });
});
