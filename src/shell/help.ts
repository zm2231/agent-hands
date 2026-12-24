export interface CommandSpec {
  usage: string;
  about: string;
  group: string;
  min?: number;
  max?: number;
  flags?: Record<string, "switch" | "value">;
  short?: Record<string, string>;
  more?: string;
}

const PAGES = "Pages";
const ACT = "Act on a page";
const READ = "Read a page";
const WAIT = "Wait";
const FLOWS = "Saved workflows";
const SETUP = "Cookies, network and settings";
const TABS = "Tabs and sessions";
const MANY = Infinity;

const target = "<@ref|selector>";
const on = (name: string, about: string, group = ACT): CommandSpec => ({ usage: `${name} ${target}`, about, group, min: 1 });

export const COMMANDS: Record<string, CommandSpec> = {
  open: { usage: "open <url> [--wait-until load|domcontentloaded|networkidle|commit]", about: "Go to a page. Waits until it has loaded and stopped changing", group: PAGES, min: 1, flags: { "--wait-until": "value" }, more: "With --headers '<json>' those headers go only to this page's own site, also on later requests." },
  back: { usage: "back", about: "Go back one page", group: PAGES },
  forward: { usage: "forward", about: "Go forward one page", group: PAGES },
  reload: { usage: "reload", about: "Reload the page", group: PAGES },

  click: on("click", "Click an element"),
  dblclick: on("dblclick", "Double-click an element"),
  fill: { usage: `fill ${target} <text>`, about: "Replace the text in a field", group: ACT, min: 1, max: MANY },
  type: { usage: `type ${target} <text>`, about: "Type into a field key by key", group: ACT, min: 1, max: MANY },
  press: { usage: "press <key>", about: "Press a key, such as Enter or Control+a", group: ACT, min: 1 },
  keydown: { usage: "keydown <key>", about: "Hold a key down", group: ACT, min: 1 },
  keyup: { usage: "keyup <key>", about: "Let a key go", group: ACT, min: 1 },
  hover: on("hover", "Move the pointer over an element"),
  focus: on("focus", "Focus an element"),
  check: on("check", "Tick a checkbox"),
  uncheck: on("uncheck", "Untick a checkbox"),
  select: { usage: `select ${target} <value...>`, about: "Choose options in a list", group: ACT, min: 2, max: MANY },
  drag: { usage: `drag ${target} ${target}`, about: "Drag one element onto another", group: ACT, min: 2 },
  upload: { usage: `upload ${target} <file...>`, about: "Choose files in a file field", group: ACT, min: 2, max: MANY },
  scroll: { usage: "scroll [up|down|left|right|top|bottom] [pixels]", about: "Scroll the page, or the part that fills it", group: ACT, max: 2 },
  scrollintoview: on("scrollintoview", "Scroll until an element is in view"),
  find: { usage: "find <role|text|label|placeholder|alt|title|testid|first|last> <value> [action] [text] [--name <name>] [--exact]", about: "Find an element another way and act on it (click by default)", group: ACT, min: 2, max: MANY, flags: { "--name": "value", "--exact": "switch" }, more: "Also: find nth <n> <selector> [action] [text]\nActions: click, dblclick, fill, type, check, uncheck, hover, focus, text" },
  "mouse move": { usage: "mouse move <x> <y>", about: "Move the pointer", group: ACT, min: 2 },
  "mouse down": { usage: "mouse down [left|right|middle]", about: "Press a mouse button", group: ACT, max: 1 },
  "mouse up": { usage: "mouse up [left|right|middle]", about: "Release a mouse button", group: ACT, max: 1 },
  "mouse wheel": { usage: "mouse wheel [dy] [dx]", about: "Turn the wheel", group: ACT, max: 2 },
  "dialog accept": { usage: "dialog accept [text]", about: "Accept the open dialog, or those that open from now on", group: ACT, max: 1, more: "Until you say otherwise, dialogs are dismissed as they open. Each one is reported on the command that opened it. Only a workflow leaves one open." },
  "dialog dismiss": { usage: "dialog dismiss", about: "Dismiss the open dialog, or those that open from now on", group: ACT },

  snapshot: { usage: "snapshot [-i] [-c] [-d <levels>] [-s <@ref|selector>]", about: "Show the page as text, with a ref for each element", group: READ, flags: { "--interactive": "switch", "--compact": "switch", "--depth": "value", "--selector": "value" }, short: { "-i": "--interactive", "-c": "--compact", "-d": "--depth", "-s": "--selector" }, more: "-i, --interactive   only elements you can act on\n-c, --compact       leave out containers that have no name\n-d, --depth <n>     at most n levels\n-s, --selector      only this part of the page\n\nUse a ref as @e5: z-agent-browser click @e5. Take a new snapshot after the page changes." },
  eval: { usage: "eval <javascript>", about: "Run JavaScript in the page and print the result as JSON", group: READ, min: 1, max: MANY, more: "await works. A script may take 30 seconds." },
  screenshot: { usage: "screenshot [@ref|selector] [path] [--full] [--compare <earlier.png>]", about: "Save a picture of the page (.png or .jpg)", group: READ, max: 2, flags: { "--compare": "value", "--max-changed": "value" }, more: "-f, --full            the whole page, not only the part in view\n--compare <file>      say how much changed since that .png screenshot, and where, with a marked picture\n--max-changed <n>     with --compare: fail when more than n percent changed\n\nWithout a path the file goes to the temporary folder and its path is printed." },
  accessibility: { usage: "accessibility [@ref|selector] [--strict]", about: "Find what breaks the WCAG rules, and how to fix it", group: READ, max: 1, flags: { "--strict": "switch" }, more: "Checks levels A and AA with axe-core, worst first. A program finds only part of the problems.\n--strict   fail when there is a problem" },
  speed: { usage: "speed [--strict]", about: "Show how fast the page loaded, and what held it up", group: READ, flags: { "--strict": "switch" }, more: "Measures the last full load, and jumps since then: reload to measure again. The page itself keeps the list of requests, usually up to 250. For a slow phone, first: set device iPhone 15, set network slow 4g, set cpu 4.\n--strict   fail when there is a problem" },
  film: { usage: "film [path] [--click <@ref|selector>] [--for <ms>] [--frames <n>]", about: "Show a few seconds of the page as one picture", group: READ, max: 1, flags: { "--click": "value", "--for": "value", "--frames": "value" }, more: "Saves pictures side by side with their times, to see an animation or how a page loads.\n--click <element>   click it right after the first picture\n--for <ms>          how long, 2000 unless given, up to 10000\n--frames <n>        2 to 12, 8 unless given" },
  layout: { usage: "layout [@ref|selector] [--strict]", about: "Find what is cut off, covered or too wide", group: READ, max: 1, flags: { "--strict": "switch" }, more: "Without an element it checks the whole page. With one it also prints its size and main styles.\n--strict   fail when there is a problem" },
  pdf: { usage: "pdf <path>", about: "Save the page as a PDF", group: READ, min: 1 },
  "get text": { ...on("get text", "Print an element's text", READ) },
  "get html": { ...on("get html", "Print the HTML inside an element", READ) },
  "get value": { ...on("get value", "Print a field's value", READ) },
  "get attr": { usage: `get attr ${target} <name>`, about: "Print an attribute", group: READ, min: 2 },
  "get box": { ...on("get box", "Print an element's position and size", READ) },
  "get count": { usage: "get count <selector>", about: "Count matching elements", group: READ, min: 1 },
  "get url": { usage: "get url", about: "Print the page's address", group: READ },
  "get title": { usage: "get title", about: "Print the page's title", group: READ },
  "is visible": { ...on("is visible", "Print true or false", READ) },
  "is enabled": { ...on("is enabled", "Print true or false", READ) },
  "is checked": { ...on("is checked", "Print true or false", READ) },
  console: { usage: "console [--clear]", about: "Print what the page logged", group: READ, flags: { "--clear": "switch" } },
  errors: { usage: "errors [--clear]", about: "Print the page's uncaught errors", group: READ, flags: { "--clear": "switch" } },

  wait: { usage: `wait <ms|@ref|selector> | --text <text> | --url <part or pattern> | --load <state> | --fn <javascript> [--timeout <ms>]`, about: "Wait for a time, an element, text, an address or a condition", group: WAIT, max: 1, flags: { "--url": "value", "--load": "value", "--fn": "value", "--text": "value", "--timeout": "value" }, short: { "-u": "--url", "-l": "--load", "-f": "--fn", "-t": "--text" }, more: "All but a time fail after 30 seconds, or sooner with --timeout.\nStates for --load: load, domcontentloaded, networkidle" },

  run: { usage: "run <name|file.json|script> [--<input> <value>...] [--until <step>] [--allow-submits] [-- <script arguments>]", about: "Run a saved workflow, or a Playwright script or test, in the open page", group: FLOWS, max: 1, more: `A workflow is a file in the project's .agent-hands/workflows, such as sign-in.json:
  {"name": "sign-in", "inputs": ["email", {"name": "password", "secret": true}], "steps": [
    {"action": "open", "url": "http://localhost:3000/login"},
    {"action": "type", "label": "Email", "text": "%{email}"},
    {"action": "type", "label": "Password", "text": "%{password}"},
    {"action": "click", "role": "button", "name": "Sign in", "submits": true},
    {"action": "wait", "text": "Welcome"},
    {"action": "text", "selector": "#name", "as": "who"}
  ]}
The agent-hands browser tool saves and runs the same files, and its steps are that tool's actions.
Actions: open, navigate, click, type, press_key, select, hover, drag, upload, scroll, wait, pause, dialog, text, find, evaluate, screenshot, film, layout, accessibility, speed, resize, emulate, script.
Name an element with role and name, label, test_id or selector. "as" keeps a result for %{who} in later steps.

--<input> <value>    a value for the workflow; --input <name>=<value> when the name is also an option here
--until <step>       stop after this step, by number or "as" name, and leave the page open for other commands
--allow-submits      run steps marked "submits": true; without it the run pauses before each
--cases <file.json>  run once for each set of inputs in this list, such as [{"width":390},{"width":1280}]
run --continue       go on after a pause, or from the step that failed; takes --until and --allow-submits
run --from <step>    go on from this step
run --stop           stop the run after its current step
run                  wait for the run and show what happened since
--run <id>           another run than the session's last

For what only the user can do, such as a login or a 2FA code, use a pause step:
  {"action":"pause","need":"Sign in to GitHub","url":"/dashboard"}
The answer is "waiting" with a link to give the user. It opens the page in a window on this computer,
and its login comes back here. Then "run" waits until the text, url or element appears.

A script is a .mjs, .js, .ts or .py file, or one of the project's own Playwright tests:
  z-agent-browser run check.mjs -- --size 390
  z-agent-browser run tests/checkout.spec.ts --until 24
It gets page, context, browser and request from this session, logins included. A script that launches
its own browser gets this session instead, so it runs unchanged and the page stays open afterwards.
--until <line> stops before that line. Start the app first: a server started by the test's config ends with it.
As a workflow step: {"action": "script", "file": "check.mjs", "args": ["%{size}"], "as": "found"}, with
the file relative to the workflow. It counts as submitting unless the step says "submits": false.

A run goes on if this command is ended. It exits with 0 when the workflow is done or stopped where asked, and 1 otherwise.` },
  workflows: { usage: "workflows", about: "List the project's saved workflows and their inputs", group: FLOWS },

  "cookies get": { usage: "cookies [get]", about: "Print the cookies", group: SETUP },
  "cookies set": { usage: "cookies set <name> <value> [--domain <domain>] [--path <path>] [--url <url>] [--expires <seconds>] [--http-only] [--secure] [--same-site Strict|Lax|None]", about: "Set a cookie, for the open page's site unless you name another", group: SETUP, min: 2, flags: { "--domain": "value", "--path": "value", "--url": "value", "--expires": "value", "--http-only": "switch", "--secure": "switch", "--same-site": "value" }, short: { "--httpOnly": "--http-only", "--sameSite": "--same-site" } },
  "cookies clear": { usage: "cookies clear", about: "Delete the cookies", group: SETUP },
  "storage local": { usage: "storage local [get [key] | set <key> <value> | clear]", about: "Read or change localStorage", group: SETUP, max: 3 },
  "storage session": { usage: "storage session [get [key] | set <key> <value> | clear]", about: "Read or change sessionStorage", group: SETUP, max: 3 },
  "downloads": { usage: "downloads [id]", about: "List the tab's downloads and their files, or wait for one", group: SETUP, max: 1, more: "A click that downloads says where the file is. With an id, it waits up to 30 seconds for that download." },
  "network route": { usage: "network route <url pattern> [--body <text>] [--status <code>] [--content-type <type>] [--abort]", about: "Answer matching requests yourself, or block them", group: SETUP, min: 1, flags: { "--body": "value", "--status": "value", "--content-type": "value", "--abort": "switch" }, more: "A pattern such as '**/api/items/**'. The newest matching route wins." },
  "network unroute": { usage: "network unroute [url pattern]", about: "Undo one route, or all", group: SETUP, max: 1 },
  "network requests": { usage: "network requests [--filter <text>] [--failed] [--clear]", about: "List the tab's latest requests with their ids", group: SETUP, flags: { "--filter": "value", "--failed": "switch", "--clear": "switch" }, more: "--failed keeps those that failed or were answered with an error." },
  "network get": { usage: "network get <id> [--secrets]", about: "Print one request with its headers and response body", group: SETUP, min: 1, flags: { "--secrets": "switch" }, more: "The id comes from network requests, such as r12. Cookies and tokens in headers are hidden unless you pass --secrets.\nA body that is not text is saved to a file." },
  "set viewport": { usage: "set viewport <width> <height>", about: "Resize the page", group: SETUP, min: 2 },
  "set headers": { usage: "set headers '<json>'", about: "Send these headers to every site", group: SETUP, min: 1, more: "To send a token to one site only, use open <url> --headers '<json>'." },
  "set device": { usage: "set device <name|none>", about: "Act as a phone or tablet", group: SETUP, min: 1, max: 6, more: "Such as iPhone 15, Pixel 8 landscape or iPad Mini: its size, touch, pixel density and user agent. Reload the page for a site that decides by user agent. It is still Chrome, so it does not show Safari's own bugs." },
  "set network": { usage: "set network <3g|slow 4g|fast 4g|offline|none>", about: "Slow the network down", group: SETUP, min: 1, max: 2 },
  "set cpu": { usage: "set cpu <times slower>", about: "Slow the processor down, 1 to 20", group: SETUP, min: 1, max: 1 },
  "set offline": { usage: "set offline [on|off]", about: "Cut or restore the network", group: SETUP, max: 1 },
  "set geo": { usage: "set geo <latitude> <longitude>", about: "Set the location pages see", group: SETUP, min: 2 },
  "set media": { usage: "set media [dark|light] [reduced-motion]", about: "Set the color scheme and motion preference", group: SETUP, min: 1, max: 2 },
  "state save": { usage: "state save <path>", about: "Save cookies and localStorage to a file", group: SETUP, min: 1 },
  "state load": { usage: "state load <path>", about: "Start the session over with a saved state", group: SETUP, min: 1 },

  tab: { usage: "tab", about: "List the tabs", group: TABS },
  "tab list": { usage: "tab list", about: "List the tabs", group: TABS },
  "tab new": { usage: "tab new [url]", about: "Open a tab and switch to it", group: TABS, max: 1 },
  "tab close": { usage: "tab close [n]", about: "Close a tab", group: TABS, max: 1 },
  "tab switch": { usage: "tab <n>", about: "Switch to a tab", group: TABS, min: 1 },
  start: { usage: "start [--stealth] [--headed] [--persist]", about: "Start the session, or start it over with other options", group: TABS },
  status: { usage: "status", about: "Say whether the session is open, also while a command runs", group: TABS },
  session: { usage: "session", about: "Print the session's name", group: TABS },
  "session list": { usage: "session list", about: "List the open sessions", group: TABS },
  close: { usage: "close [--all]", about: "Close the session. The browser ends with the last one", group: TABS, flags: { "--all": "switch" } },
  install: { usage: "install", about: "Nothing to install: it runs on Google Chrome", group: TABS },
};
COMMANDS.cookies = COMMANDS["cookies get"];

const HIDDEN = new Set(["tab list", "cookies"]);

const OPTIONS = `Options
  --session <name>         Use a separate browser with its own cookies and tabs (or AGENT_BROWSER_SESSION)
  --json                   Print {"success":…,"data":…}
  --headers <json>         With open: send headers to that site only
  --stealth                With start or the first open: look like an ordinary Chrome
  --headed                 With start or the first open: show the window
  --persist, -p            Keep the session's logins for next time (or AGENT_BROWSER_PERSIST=1)
  --state <file>           Start with saved cookies and localStorage; with --persist, keep them there
  --user-agent <text>, --proxy <url>, --args <a,b>, --executable-path <path>, --ignore-https-errors
  --help, --version`;

const PLAYWRIGHT = [
  "Coming from Playwright: the same steps here. Its selector strings work too, in quotes",
  ...[
    ["getByRole('button', { name: 'Save' })", "find role button click --name Save"],
    ["  inside a region, by exact names", "click 'role=region[name=\"Folder\"] >> role=button[name=\"Open\"]'"],
    ["getByLabel('Email').fill('a@b.c')", "find label Email fill a@b.c"],
    ["getByTestId('save').click()", "find testid save click"],
    ["setInputFiles('data.csv')", "upload 'input[type=file]' data.csv"],
    ["getByText('Saved').waitFor()", "wait --text Saved"],
    ["waitForURL('**/done')", "wait --url '**/done'"],
    ["API call to the page's own site", "eval \"fetch('/api', { method: 'POST' }).then(r => r.ok ? r.text() : Promise.reject(Error(r.status)))\""],
    ["setViewportSize({ width, height })", "set viewport 390 844"],
  ].map(([from, to]) => `  ${from.padEnd(40)}${to}`),
  "  For text or a selector, one visible match is enough. These waits give up after 30 seconds, the most --timeout allows.",
  "  A failed command exits with an error status, so a script with set -e stops there. Loop over sizes or pages in the shell.",
];

export function helpFor(topic?: string): string {
  if (topic) {
    const names = Object.keys(COMMANDS).filter((name) => name === topic || name.startsWith(`${topic} `)).filter((name) => !HIDDEN.has(name) || name === topic && topic !== "cookies");
    if (names.length > 0) {
      return names.map((name) => {
        const { usage, about, more } = COMMANDS[name];
        return [`z-agent-browser ${usage}`, `  ${about}.`, ...(more ? ["", ...more.split("\n").map((line) => `  ${line}`)] : [])].join("\n");
      }).join("\n\n") + "\n\nOptions for every command: z-agent-browser --help";
    }
  }
  const lines = [
    "z-agent-browser: a private Chrome for testing pages from the shell.",
    "For the user's own Chrome, with their logins, use the agent-hands browser tool instead.",
    "",
    "  z-agent-browser open localhost:3000",
    "  z-agent-browser snapshot -i        # - button \"Save\" [ref=e5]",
    "  z-agent-browser click @e5",
    "  z-agent-browser screenshot page.png",
    "  z-agent-browser close              # sessions also close after 30 minutes without use",
    "",
    ...PLAYWRIGHT,
  ];
  for (const group of [PAGES, ACT, READ, WAIT, FLOWS, SETUP, TABS]) {
    lines.push("", group);
    for (const [name, { usage, about, group: own }] of Object.entries(COMMANDS)) {
      if (own === group && !HIDDEN.has(name)) lines.push(usage.length > 38 ? `  ${usage}\n${" ".repeat(42)}${about}` : `  ${usage.padEnd(40)}${about}`);
    }
  }
  return [...lines, "", OPTIONS].join("\n");
}
