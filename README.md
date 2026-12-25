# agent-hands

[![npm version](https://img.shields.io/npm/v/@zmerchant/agent-hands?logo=npm&color=cb3837)](https://www.npmjs.com/package/@zmerchant/agent-hands)
[![macOS](https://img.shields.io/badge/platform-macOS-000000?logo=apple&logoColor=white)](https://www.npmjs.com/package/@zmerchant/agent-hands)

Gives your agent hands. Real ones.

OpenAI built the best computer use out of any model and kept it locked inside Codex. agent-hands takes that same signed binary and exposes it as a standard MCP server. Claude, Hermes, OpenClaw, whatever agent you use; it can now see your screen, click buttons, type text, scroll through apps, and drive your actual logged-in Chrome. The full desktop and browser, not a sandbox.

## What this actually does

Your agent gets two capabilities through one server:

**Desktop control.** Read the accessibility tree and screenshot of any running macOS app. Click elements, type text, press key combos, scroll, drag, set values. The agent sees what you see and acts on it directly.

**Browser control.** Connect to your real Chrome session with all your cookies, logins, and tabs intact. Open URLs, click elements, fill forms, take screenshots, run JavaScript, read network activity. No fake browser, no separate profile.

Both run through standard MCP (stdio), so any agent that speaks the protocol can use them.

## Setup

Add to your agent's MCP config:

```json
{
  "mcpServers": {
    "agent-hands": {
      "command": "npx",
      "args": ["-y", "@zmerchant/agent-hands@latest"]
    }
  }
}
```

`npx` fetches the package on first run and caches it. Your agent now has hands.

### Updating

With the `@latest` config above, restart your agent (the MCP server process) and `npx` pulls the newest published version. There is no separate update command. To pin a version instead, replace `@latest` with `@0.3.1`; you then update by bumping that number.

### From source instead

```bash
git clone https://github.com/zm2231/agent-hands.git
cd agent-hands
npm install && npm run build
```

Then point the config at the local build (`"command": "node", "args": ["/path/to/agent-hands/dist/index.js"]`). A source checkout does not auto-update; `git pull && npm run build` to update.

### What you need installed

- **Node.js 22+**
- **Codex Computer Use** (ships inside the ChatGPT macOS app):
  1. Install [ChatGPT for Mac](https://openai.com/chatgpt/mac/) at `/Applications/ChatGPT.app`
  2. Open ChatGPT > Settings > enable **Computer Use**
  3. Grant **Screen Recording** and **Accessibility** permissions (System Settings > Privacy & Security)
- For headless browsers, Google Chrome. For control of your own Chrome, one of two transports:
  - **Extension (recommended, reaches your real logged-in profile).** Load the unpacked MV3 extension and register its native host once, then agent-hands drives your actual Chrome with your cookies, logins, and tabs. No launch flag, no separate profile. See [Browser via extension](#browser-via-extension-no-debug-port) for the one-time setup.
  - **Remote-debugging port (fallback).** If no extension host is installed, agent-hands connects over Chrome's DevTools port. Launch Chrome with:
    ```
    /Applications/Google\ Chrome.app/Contents/MacOS/Google\ Chrome --remote-debugging-port=9222
    ```
    It auto-detects the port from Chrome's `DevToolsActivePort` file if present. On Chrome 136+ this attaches to a dedicated debug profile, not your default one.

No ChatGPT subscription required at runtime. agent-hands uses the signed Codex Computer Use binary directly.

## Desktop tools

| Tool | What it does |
|---|---|
| `list_apps` | List running macOS apps |
| `get_app_state` | Accessibility tree of an app, compact by default |
| `click` | Click an element or coordinate |
| `type_text` | Type text into an app |
| `press_key` | Press a key combo (`cmd+c`, `Return`, etc.) |
| `set_value` | Set the value of a UI element |
| `select_text` | Select text in an element |
| `scroll` | Scroll within an app |
| `drag` | Drag between two points |
| `perform_secondary_action` | Right-click, expand, and other secondary actions |
| `desktop_batch` | Up to 20 of the actions above against one app in a single call |

Mutation tools called with `element_index` or coordinates return the app's accessibility tree after the action, in the same compact form as `get_app_state`. Pass `screenshot: true` to any state-returning tool to include a screenshot; it is left out by default to save context.

`click`, `set_value`, `select_text`, `scroll`, and `perform_secondary_action` accept `target` in place of `element_index`: `{ "role": "toggle button", "name": "Bold" }`. The server reads the app state itself, acts on the single matching element, and returns a one-line receipt instead of the tree, so no `get_app_state` call is needed first. `name` matches an element's name, description, value, or ID; matching is exact unless `match` is `"contains"`. If no element or several elements match, nothing happens and the response lists candidates. While an app's content keeps changing, Computer Use may return only the elements that changed since an earlier read; a target is never resolved against such a partial tree, so use `element_index` instead.

`get_app_state` accepts `find` to return only elements whose name, description, value, ID, or help text contains the given text, each with its parent path, instead of the full tree.

Long values in the tree are shortened to 200 characters. A tree still over 8,000 characters comes back compact: elements are kept breadth-first up to about 5,000 characters, and each hidden region is replaced by a `… N more: names` line. `find` and `target` always search the complete tree, and `full: true` returns every element.

Some apps come with usage instructions from Computer Use (Chrome, Notion, Slack, Spotify, and others). Computer Use sends them with the first state of each connection, and agent-hands reconnects after 30 seconds idle, so they would otherwise repeat after every pause. They are included the first time an app's state is returned, again when they change or after 10 minutes, and otherwise replaced by a one-line pointer; pass `instructions: true` to `get_app_state` to include the most recent copy.

`desktop_batch` lets you send up to 20 same-app actions in a single call. One connection, sequential execution, roughly a second saved per action in round-trip overhead. Mutations report `ok` or their error; add a `get_app_state` action where you want the state returned. Each action that uses `target` is resolved against state read immediately before it runs, so earlier actions that change the UI do not leave it acting on stale indexes.

### Context cost

Estimated tokens for one `get_app_state` call, measured on real app states. Base Computer Use returns the whole tree and a screenshot on every call; agent-hands caps long values, compacts large trees, and leaves the screenshot out unless `screenshot: true` is passed. Text is counted at 3.5 characters per token, and screenshots at Claude's image rate for the window size.

| App | Base Computer Use | agent-hands | Saved |
|---|---|---|---|
| Calculator | 1,009 | 509 | 50% |
| Finder | 3,071 | 1,506 | 51% |
| Chrome | 7,268 | 1,645 | 77% |
| Word | 9,036 | 1,535 | 83% |
| Slack | 10,622 | 1,991 | 81% |
| Notion | 12,919 | 2,161 | 83% |
| ChatGPT | 23,334 | 1,627 | 93% |
| Spotify | 25,816 | 1,854 | 93% |

Acting by `target` saves more, because no state is returned at all. Computing 7 + 1 in Calculator takes a state read and four clicks with base Computer Use, each returning the tree and a screenshot (about 5,500 tokens). As one `desktop_batch` of four target clicks and a `find` for the result, it returns about 120 tokens. `find "zoom"` in Word returns 5 of 171 elements in about 120 tokens instead of the full tree.

## Browser actions

One tool (`browser`) drives two kinds of browser. Call `help` for the full reference.

- **Your Chrome**, with your logins. This is the default. Agents see your open tabs with `tabs` and work only in the ones they pick; a new tab opens in the background, in a collapsed "agents" tab group.
- **Named headless browsers**, private to the agent that opens them, for pages that need no login.

The same actions work in both: `open`, `find`, `text`, `links`, `html`, `screenshot`, `film`, `layout`, `accessibility`, `speed`, `emulate`, `click`, `hover`, `type`, `press_key`, `select`, `drag`, `upload`, `scroll`, `wait`, `navigate`, `evaluate`, `console`, `network`, `downloads`, `dialog`, `resize`, `load_all`, `raw` and `close`. `open` shows elements as `[ref=e12]`; pass `"ref": "e12"`, a `selector`, or the element's `role` and `name`, `label` or `test_id`. Elements in frames from other sites, such as payment forms, work by `ref`.

`network` lists the requests a tab has made since the agent took it, and `network` with a `request` id returns one with its headers and body. Cookies and tokens in headers are hidden unless the agent passes `"secrets": true`.

`layout` finds text that is cut off or runs out of its box, what makes the page scroll sideways, and buttons and links something else covers. Name an element to get its size, main styles and what covers it. With `strict` it fails when there is a problem. In the shell: `z-agent-browser layout --strict`.

`accessibility` finds what breaks the WCAG A and AA rules with axe-core, worst first, with how to fix each. `speed` shows how the last load of the page went: when its content showed, what jumped, what scripts blocked. Both take `strict` to fail on a problem. In the shell: `z-agent-browser accessibility`, `z-agent-browser speed`.

`film` shows a few seconds of the page as one image: pictures side by side with their times, for an animation or a page that loads. An element you name is clicked right after the first picture. In the shell: `z-agent-browser film --click "text=Open menu"`.

`emulate` shows a page as a phone does: `device` such as iPhone 15 or Pixel 8 landscape sets its size, touch, pixel density and user agent, and clicks become taps. `network` (3g, slow 4g, fast 4g, offline) and `cpu` slow the page down. In the shell: `set device iPhone 15`, `set network slow 4g`, `set cpu 4`. It is still Chrome, so it does not show Safari's own bugs.

`screenshot` with `compare` and an earlier .png says what percentage changed, lists the changed areas and saves a picture with them outlined. With `max_changed` it fails above that percentage, so a workflow can check a page against a saved picture. In the shell: `z-agent-browser screenshot now.png --compare before.png`.

An action that downloads a file returns its path, name and size, and `downloads` lists them or waits for a slow one named with `download`. Your Chrome keeps saving to its usual folder. A private browser keeps its files until it closes, so copy out what you need.

In your Chrome, `stop` lets go of the tabs and leaves them open. A tab is also let go after 20 minutes without use.

### Headless browsers

```json
{ "action": "open", "browser": "qa", "url": "http://localhost:3000" }
```

The result starts with a `ref_id` such as `qa/t3f9a1c2b4d5`, which later calls use.

- They run the installed Google Chrome with a temporary profile and no window. No setup or extension is needed.
- Each name has its own cookies, and two agents that use the same name do not share them.
- A name closes after 30 minutes without use, and `stop` with `browser` closes it at once. Chrome ends with agent-hands, even after a crash.
- agent-hands never opens a headless browser in place of your Chrome. When it cannot reach your Chrome it says so and names this option.

### Several steps in one call

`browser_batch` runs up to 20 browser actions in one tab, in your Chrome or a headless browser. Nothing else can act in that tab until it finishes.

```json
{ "browser": "qa", "steps": [
  { "action": "open", "url": "http://localhost:3000" },
  { "action": "wait", "selector": "h1" },
  { "action": "evaluate", "expression": "document.title", "as": "title" },
  { "action": "type", "selector": "#search", "text": "%{title}" },
  { "action": "screenshot" }
] }
```

- To work in a tab that is already open, give its `ref_id` instead of `browser`.
- The first failure stops the rest, and the answer says which steps ran. `continue_on_error` runs them all.
- `as` keeps a step's result, and later steps use it as `%{name}`. In an expression it becomes a quoted string, so write no quotes around it.
- Opening a url in a batch returns only the new `ref_id`. Add `{ "action": "open" }` to read the page.
- Long results are shortened to fit one answer, each with a handle for `read_result`.

### Saved workflows

Steps that worked can be saved and run again on other values, from the tool or the shell. Add `save_as` to a batch, and name elements by `role`, `label`, `test_id` or `selector`, since a page ref is gone by the next run:

```json
{ "browser": "qa", "save_as": "sign-in", "description": "Signs in with a test account",
  "inputs": { "email": "a@b.c", "password": "…" }, "secret": ["password"],
  "steps": [
    { "action": "open", "url": "http://localhost:3000/login" },
    { "action": "type", "label": "Email", "text": "%{email}" },
    { "action": "type", "label": "Password", "text": "%{password}" },
    { "action": "click", "role": "button", "name": "Sign in" },
    { "action": "wait", "text": "Welcome" }
] }
```

That writes `.agent-hands/workflows/sign-in.json` in your project, without the values. Run it with either of these:

```json
{ "browser": "qa", "workflow": "sign-in", "inputs": { "email": "a@b.c", "password": "…" } }
```

```bash
z-agent-browser run sign-in --email a@b.c --password "$TEST_PASSWORD"
```

- `until` stops after a step, given by number or its `as` name, and leaves the page open.
- A step that fails stops the run and the answer shows the page. Fix the page or the file, then go on with `"run": "<id>", "continue": true`, or `run --continue` in the shell.
- Mark a step that sends, buys, posts or deletes with `"submits": true`. The run pauses before it unless you pass `allow_submits`. A step that was tried once is not repeated unless you go on `from` that very step.
- For what only you can do, such as a login or a 2FA code, a step or a single call can be `{"action":"pause","need":"Sign in to GitHub","url":"/dashboard"}`. The agent gets "waiting" at once and goes on when that text, address or element appears, for up to 1 hour unless `timeout_ms` says otherwise. In your Chrome you get a notification that opens the tab. A private browser has no window, so the agent gives you a link that opens the page in one on this computer; once you are done, its cookies and storage go back to the private browser and the window closes.
- `cases` runs a workflow once for each set of inputs, such as `[{"width":390},{"width":1280}]`, each in its own tab, and answers with one line per case.
- A run may take longer than one call. After 90 seconds the call answers with the run's id, and `"run": "<id>"` waits for the rest.
- A secret input is never written to the file and shows as `%{password}` in answers.
- The `workflows` action, or `z-agent-browser workflows`, lists what a project has saved.

#### Playwright scripts and tests

`z-agent-browser run check.mjs`, or `{"browser":"qa","workflow":"check.mjs"}` with the tool, runs a `.mjs`, `.js`, `.ts` or `.py` file in the session's open page, the latest one if it has several. The script gets `page`, `context`, `browser` and `request` with the session's logins. One that launches its own browser gets the session's instead, so it runs unchanged, with the Playwright its project has installed, and the page stays open afterwards.

- `z-agent-browser run tests/checkout.spec.ts --until 24` runs one of the project's own Playwright tests and stops before line 24, so you can look at the page and go on by hand. Only the test around that line runs. Without `--until` the file's first test gets the open page, and each later one its own, as Playwright does. Start your app first: a server started by the test's config ends with it.
- A script's own arguments go after `--`, or in `args`. What it prints is the answer. It is ended after 5 minutes unless `timeout_ms` says otherwise.
- As a workflow step it is `{"action":"script","file":"check.mjs","args":["%{size}"],"as":"found"}`, with the file relative to the workflow. A saved script step counts as submitting unless it has `"submits": false`.
- In your own Chrome a script gets only the tab it was given, and it must be JavaScript that uses `page`. Playwright tests and Python need a private browser.

### Reading only what changed

Every `open` and `find` answer has a `revision` of the whole page. Pass it back as `since` to get only the lines removed and added after that read. Or add `"observe": true` to an action such as `click` or `type`, and its answer includes what changed since the page was last read:

```
ref_id: qa/t1f0c
result: Clicked e5
title: Shop
url: http://localhost:3000/
revision: 9b1d22c4
changes: 1 lines removed, 1 added since 41e07a9f
lines: 1-3

@ line 12
- - text: Cart is empty
+ - text: 1 item in your cart
```

The last 5 revisions of a tab are kept. With an older one, or when most of the page changed, you get the whole page. In your Chrome an element keeps its number while its page stays open, and a number from a page the tab has left is refused. After 20 minutes without a call to the tab, open it again for new numbers and revisions.

### From the shell

The package also installs `z-agent-browser`, which drives the same kind of private Chrome from a shell script:

```bash
npm install -g @zmerchant/agent-hands
z-agent-browser open localhost:3000
z-agent-browser snapshot -i          # - button "Save" [ref=e5]
z-agent-browser click @e5
z-agent-browser screenshot page.png
z-agent-browser close
```

`--session <name>` gives each test its own browser, with separate cookies and tabs. The first command starts one background process, which ends with the last session; a session also closes after 30 minutes without use. Everything ends with that process, including Chrome.

- `open <url> --headers '{"Authorization":"Bearer …"}'` sends the headers to that site only, also after a redirect to another one.
- `--persist` keeps a session's logins in `~/.z-agent-browser/sessions/`, readable only by you.
- `start --stealth` hides the signs of an automated Chrome. `start --headed` shows the window.
- Dialogs are dismissed as they open, and the command says so. Run `dialog accept` first to accept them. In a workflow they stay open for a `dialog` step.
- `run <name>` runs a [saved workflow](#saved-workflows) and leaves its page open for the next command.

`z-agent-browser --help` lists every command. It replaces the separate `z-agent-browser` package: uninstall that one first, since both install the same command.

### Browser via extension (no debug port)

By default the browser surface uses the unpacked MV3 extension when its native-host manifest is installed and reachable. Otherwise it connects to Chrome over the remote-debugging port. The extension path drives your real Chrome profile without a `--remote-debugging-port` launch flag. Install agent-hands globally or use a source checkout. Running the host from `npx` is not supported because its cache path is not stable across updates.

1. Load the extension: open `chrome://extensions`, enable Developer mode, choose **Load unpacked**, and select the `extension/` directory. Copy the resulting extension ID (stable across reloads because the manifest pins a `key`).
2. Register the native host, allowlisting the extension ID:
   ```bash
   agent-hands install-browser-host <extension-id>
   ```
   The default target is Chrome. Use `--browser brave`, `--browser edge`, `--browser chromium`, or `--browser all` to write the matching native-host manifests. Re-running the command safely merges extension IDs. `agent-hands uninstall-browser-host` removes every matching manifest, the launcher, and the install record; pass `--browser ...` to remove one browser family. Use `agent-hands browser-host-status` to diagnose an installation.
3. Start agent-hands, then reload the unpacked extension before calling `browser start`. Automatic selection probes the installed host for three seconds before falling back to TCP. Set `AGENT_HANDS_BROWSER_TRANSPORT=extension` to require the extension, or `AGENT_HANDS_BROWSER_TRANSPORT=tcp` to require remote-debugging TCP. The extension connects when Chrome starts and when its profile opens again. After five failed attempts it retries once a minute. It needs at least one Chrome window open in the profile where it is installed.

On a global install, run `npm update -g @zmerchant/agent-hands`; in a source checkout, run `git pull`. Neither update needs host reinstallation because the installed launcher points at the stable installation path. Re-run `agent-hands install-browser-host <extension-id>` after changing Node versions. The launcher records the Node binary that ran the install (`process.execPath`, which resolves symlinks, so Homebrew installs record a versioned Cellar path); pass `--node-path /opt/homebrew/bin/node` to record a path that survives Node upgrades.

The native host exposes a per-user stable local broker socket. Each agent-hands server authenticates as its own controller, so separate controllers can drive different claimed tabs concurrently. A tab already claimed by another controller is rejected rather than shared silently. With this transport, `browser start` attaches to your live tabs; it does not launch Chrome.

## Configuration

Only enable the surface you need:

```bash
AGENT_HANDS_SURFACES=desktop node dist/index.js   # desktop only
AGENT_HANDS_SURFACES=browser node dist/index.js   # browser only
```

Or in your MCP config:

```json
{
  "env": { "AGENT_HANDS_SURFACES": "desktop" }
}
```

| Variable | Default | What it does |
|---|---|---|
| `AGENT_HANDS_SURFACES` | `desktop,browser` | Which surfaces to enable |
| `AGENT_HANDS_NOTIFY_COMMAND` | none | A shell command run when an agent pauses for you, with what it needs as its last argument and the link to the window, if there is one, in `AGENT_HANDS_LINK` |
| `AGENT_HANDS_KEEP_FRONT_APP` | on | macOS: when a page in your Chrome opens a tab and Chrome comes forward, put the app you were in back in front. `0` turns it off |
| `AGENT_HANDS_TAB_GROUP` | on | Put the tabs agents open in your Chrome in a collapsed tab group named "agents". A tab that opens from one of your own tabs stays beside it. Needs the extension. `0` turns it off |
| `AGENT_HANDS_BROWSER_TRANSPORT` | auto | Browser transport: auto-detect extension then TCP, `tcp` (debug port), or `extension` (required unpacked MV3 extension + native host) |
| `CDP_HOST` | `127.0.0.1` | Chrome debug host |
| `CDP_PORT` | `9222` | Chrome debug port |

## How it works under the hood

The desktop surface dispatches to OpenAI's signed `codex app-server` binary (the same one Codex uses) through a retained session. The agent never runs its own model; it just executes what your agent asks for. Sessions stay alive across calls so Computer Use activation persists between reading the screen and acting on it. 30 seconds of idle closes the session automatically; if it dies, the next call creates a fresh one.

The browser surface speaks the Chrome DevTools Protocol over one of two transports, chosen automatically. When the extension's native-host manifest is installed and reachable, it drives your real logged-in Chrome through an unpacked MV3 extension and a native-messaging broker, bridged to servers over authenticated controller connections; commands run via `chrome.debugger`, so there is no separate debug profile and no `--remote-debugging-port` flag. Without the extension it falls back to CDP over Chrome's remote-debugging port. `AGENT_HANDS_BROWSER_TRANSPORT` forces either path.

## License

MIT
