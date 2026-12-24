import { homedir } from "node:os";
import { extname, resolve } from "node:path";
import { checkFilm } from "../browser/film.js";
import { COMMANDS } from "./help.js";

export interface Launch {
  headed?: boolean;
  stealth?: boolean;
  persist?: boolean;
  ignoreHttpsErrors?: boolean;
  state?: string;
  userAgent?: string;
  proxy?: string;
  executablePath?: string;
  args?: string[];
}

export interface Command {
  name: string;
  [field: string]: unknown;
}

export type Parsed =
  | { kind: "help"; topic?: string }
  | { kind: "version" }
  | { kind: "run"; json: boolean; session: string; launch: Launch; command: Command };

export class UsageError extends Error {}

const UPSTREAM = "Upstream's agent-browser may: npx agent-browser --help";

const VALUE_FLAGS = new Set(["--session", "--headers", "--executable-path", "--proxy", "--args", "--user-agent", "--state"]);
const SWITCHES = new Map([
  ["--json", "json"], ["--full", "full"], ["-f", "full"], ["--headed", "headed"], ["--stealth", "stealth"],
  ["--persist", "persist"], ["-p", "persist"], ["--ignore-https-errors", "ignoreHttpsErrors"],
]);
const REFUSED = new Map([
  ["--cdp", "Driving a Chrome that is already running is what the agent-hands browser tool does."],
  ["--profile", "Use --persist to keep a session's logins, or --state <file> to load saved ones."],
  ["--extension", UPSTREAM],
  ["--debug", "Errors say what happened."],
  ["--backend", "It always drives the installed Google Chrome."],
  ["--session-name", "Use --session <name> --persist."],
]);
const REFUSED_ENV = new Map([
  ["AGENT_BROWSER_PROFILE", "--profile"], ["AGENT_BROWSER_EXTENSIONS", "--extension"],
  ["AGENT_BROWSER_BACKEND", "--backend"], ["AGENT_BROWSER_SESSION_NAME", "--session-name"],
]);
const REFUSED_COMMANDS = new Map([
  ["connect", "Driving a Chrome that is already running is what the agent-hands browser tool does."],
  ["frame", "Refs from snapshot reach into frames, so use those."],
  ["viewport", "Use set viewport <width> <height>."], ["text", "Use get text <selector>, such as get text body."],
  ["content", "Use get html html, or get text body."], ["html", "Use get html <selector>."], ["url", "Use get url."], ["title", "Use get title."],
  ["trace", UPSTREAM], ["record", UPSTREAM], ["highlight", UPSTREAM], ["window", "Use tab new."],
  ["set credentials", "Use set headers with an Authorization header."],
]);
const ALIASES = new Map([
  ["goto", "open"], ["navigate", "open"], ["quit", "close"], ["exit", "close"], ["stop", "close"],
  ["key", "press"], ["scrollinto", "scrollintoview"], ["route", "network route"], ["unroute", "network unroute"], ["requests", "network requests"],
  ["set geolocation", "set geo"], ["set auth", "set credentials"],
]);
const GROUPS = new Set(["get", "is", "set", "network", "storage", "cookies", "tab", "state", "mouse", "dialog", "session"]);
const TAKES_TEXT = new Set(["eval", "fill", "type"]);
const FIND_BY = ["role", "text", "label", "placeholder", "alt", "title", "testid", "first", "last", "nth"];
const FIND_ACTIONS = ["click", "dblclick", "fill", "type", "check", "uncheck", "hover", "focus", "text"];

const refused = (what: string, instead: string) => new UsageError(`z-agent-browser does not support ${what}. ${instead}`);
const on = (value?: string) => value === "1" || value === "true";
const fromHome = (path: string) => path.replace(/^~(?=\/|$)/, homedir());

export function parseArgs(argv: string[], env: NodeJS.ProcessEnv, cwd: string): Parsed {
  const switches = new Set<string>();
  const values = new Map<string, string>();
  const rest: string[] = [];
  let asksHelp = false;
  let literal = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const text = rest.length > 0 && TAKES_TEXT.has(rest[0]);
    if (literal) rest.push(arg);
    else if (arg === "--" && text) literal = true;
    else if (arg === "--" && rest[0] === "run") {
      rest.push(arg);
      literal = true;
    }
    else if (arg === "--version" || arg === "-V") return { kind: "version" };
    else if (arg === "--help" || arg === "-h") asksHelp = true;
    else if (SWITCHES.has(arg) && !(text && !arg.startsWith("--")) && !(arg === "-f" && rest[0] === "wait")) switches.add(SWITCHES.get(arg)!);
    else {
      const [, flag, inline] = /^(--[a-z-]+)(?:=([^]*))?$/.exec(arg) ?? [];
      if (flag && REFUSED.has(flag)) throw refused(flag, REFUSED.get(flag)!);
      if (!flag || !VALUE_FLAGS.has(flag)) rest.push(arg);
      else if (inline !== undefined) values.set(flag, inline);
      else {
        if (argv[i + 1] === undefined) throw new UsageError(`${flag} needs a value.`);
        values.set(flag, argv[++i]);
      }
    }
  }
  if (asksHelp || rest.length === 0 || rest[0] === "help") return { kind: "help", topic: rest[0] === "help" ? rest[1] : rest[0] };
  for (const [name, flag] of REFUSED_ENV) if (env[name]) throw refused(name, REFUSED.get(flag)!);

  const pathOf = (path: string) => resolve(cwd, fromHome(path));
  const given = (flag: string, name: string) => values.get(flag) ?? (env[name] || undefined);
  const state = given("--state", "AGENT_BROWSER_STATE");
  const executablePath = given("--executable-path", "AGENT_BROWSER_EXECUTABLE_PATH");
  const args = given("--args", "AGENT_BROWSER_ARGS")?.split(/[,\n]/).map((part) => part.trim()).filter(Boolean);
  const launch: Launch = {
    ...(switches.has("headed") || on(env.AGENT_BROWSER_HEADED) ? { headed: true } : {}),
    ...(switches.has("stealth") || on(env.AGENT_BROWSER_STEALTH) ? { stealth: true } : {}),
    ...(switches.has("persist") || on(env.AGENT_BROWSER_PERSIST) ? { persist: true } : {}),
    ...(switches.has("ignoreHttpsErrors") ? { ignoreHttpsErrors: true } : {}),
    ...(state ? { state: pathOf(state) } : {}),
    ...(executablePath ? { executablePath: pathOf(executablePath) } : {}),
    ...(args?.length ? { args } : {}),
  };
  const userAgent = given("--user-agent", "AGENT_BROWSER_USER_AGENT");
  const proxy = values.get("--proxy");
  if (userAgent) launch.userAgent = userAgent;
  if (proxy) launch.proxy = proxy;

  const session = given("--session", "AGENT_BROWSER_SESSION") ?? "default";
  if (!/^[\w.@+-]{1,100}$/.test(session) || /^\.+$/.test(session)) throw new UsageError(`"${session}" cannot be a session name: use letters, digits, - _ . @ or +, at most 100.`);
  const headers = values.has("--headers") ? headersOf(values.get("--headers")!, "--headers") : undefined;
  if (headers && !["open", "goto", "navigate"].includes(rest[0])) throw new UsageError("--headers goes with open. For every request to every site, use set headers '<json>'.");
  if (switches.has("full") && rest[0] !== "screenshot") throw new UsageError("--full goes with screenshot.");
  const command = commandOf(rest, { full: switches.has("full"), literal, headers, pathOf });
  return { kind: "run", json: switches.has("json"), session, launch, command };
}

function headersOf(text: string, from: string): Record<string, string> {
  const parsed = jsonIn(text);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new UsageError(`${from} must be a JSON object, such as '{"Authorization":"Bearer …"}'.`);
  return Object.fromEntries(Object.entries(parsed).map(([name, value]) => [name, String(value)]));
}

function jsonIn(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

export function targetOf(text: string): { ref: string } | { selector: string } {
  const ref = /^(?:@|ref=)?((?:f\d+)?e\d+)$/.exec(text)?.[1];
  return ref ? { ref } : { selector: text };
}

function webAddress(text: string): string {
  if (/^(?:https?|file|data|about|blob|chrome|view-source):/i.test(text)) return text;
  const local = /^(?:localhost|127\.|0\.0\.0\.0|\[::1\])/i.test(text);
  return `${local ? "http" : "https"}://${text}`;
}

function commandOf(words: string[], given: { full: boolean; literal: boolean; headers?: Record<string, string>; pathOf: (path: string) => string }): Command {
  let name = ALIASES.get(words[0]) ?? words[0];
  let args = words.slice(1);
  if (REFUSED_COMMANDS.has(name)) throw refused(`"${name}"`, REFUSED_COMMANDS.get(name)!);
  if (GROUPS.has(name)) {
    const standalone = COMMANDS[name] !== undefined && (args.length === 0 || args[0].startsWith("-"));
    if (!standalone && args.length > 0) {
      name = name === "tab" && /^\d+$/.test(args[0]) ? "tab switch" : `${name} ${args[0]}`;
      if (name !== "tab switch") args = args.slice(1);
      name = ALIASES.get(name) ?? name;
      if (REFUSED_COMMANDS.has(name)) throw refused(`"${name}"`, REFUSED_COMMANDS.get(name)!);
    }
  }
  if (name === "run") return runOf(args, given.pathOf);
  const spec = COMMANDS[name];
  if (!spec) {
    const known = Object.keys(COMMANDS).filter((key) => key.startsWith(`${words[0]} `)).map((key) => key.slice(words[0].length + 1));
    if (known.length > 0) throw new UsageError(`${words[0]} needs one of: ${known.join(", ")}.`);
    throw refused(`"${words[0]}"`, UPSTREAM);
  }

  const usage = () => new UsageError(`Usage: z-agent-browser ${spec.usage}`);
  const flags = new Map<string, string | true>();
  const plain: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const [, flag, inline] = /^(--?[A-Za-z][A-Za-z-]*)(?:=([^]*))?$/.exec(args[i]) ?? [];
    const key = flag ? spec.short?.[flag] ?? flag : undefined;
    const takes = key ? spec.flags?.[key] : undefined;
    const isText = takes === undefined && TAKES_TEXT.has(name) && i > 0;
    if (!key || isText || (name === "eval" && takes === undefined)) plain.push(args[i]);
    else if (takes === undefined) throw refused(`${flag} on "${name}"`, `Usage: z-agent-browser ${spec.usage}`);
    else if (takes === "switch") {
      if (inline !== undefined) throw new UsageError(`${flag} takes no value. Usage: z-agent-browser ${spec.usage}`);
      flags.set(key, true);
    }
    else {
      const value = inline ?? args[++i];
      if (value === undefined) throw new UsageError(`${flag} needs a value. Usage: z-agent-browser ${spec.usage}`);
      flags.set(key, value);
    }
  }
  if (plain.length < (spec.min ?? 0) || (plain.length > (spec.max ?? spec.min ?? 0))) throw usage();
  const text = plain.slice(name === "eval" ? 0 : 1);
  const stray = TAKES_TEXT.has(name) && text.length > 1 && !given.literal ? text.find((word) => /^--[a-z]/i.test(word)) : undefined;
  if (stray) throw new UsageError(`${stray} is not an option of ${name}. If it is part of the text, put the whole text in quotes.`);
  const flag = (key: string) => { const value = flags.get(key); return typeof value === "string" ? value : undefined; };
  const numeric = (text: string | undefined) => {
    if (text === undefined || text.trim() === "" || !Number.isFinite(Number(text))) throw usage();
    return Number(text);
  };
  const [first, second] = plain;
  const target = () => ({ target: targetOf(first) });

  switch (name) {
    case "open": return { name, url: webAddress(first), headers: given.headers, waitUntil: oneOf(flag("--wait-until"), ["load", "domcontentloaded", "networkidle", "commit"], usage) };
    case "click": case "dblclick": case "hover": case "focus": case "check": case "uncheck": case "scrollintoview":
    case "get text": case "get html": case "get value": case "get box":
    case "is visible": case "is enabled": case "is checked":
      return { name, ...target() };
    case "get count": return { name, selector: first };
    case "get attr": return { name, ...target(), attribute: second };
    case "fill": case "type": return { name, ...target(), text: plain.slice(1).join(" ") };
    case "select": return { name, ...target(), values: plain.slice(1) };
    case "drag": return { name, ...target(), to: targetOf(second) };
    case "upload": return { name, ...target(), files: plain.slice(1).map(given.pathOf) };
    case "press": case "keydown": case "keyup": return { name, key: first };
    case "scroll": return { name, direction: oneOf(first ?? "down", ["up", "down", "left", "right", "top", "bottom"], usage), amount: second === undefined ? 300 : numeric(second) };
    case "wait": {
      const kinds = ["--url", "--load", "--fn", "--text"].filter((key) => flags.has(key));
      if (kinds.length + plain.length !== 1) throw usage();
      const timeout = flags.has("--timeout") ? { timeoutMs: numeric(flag("--timeout")) } : {};
      if (Number(timeout.timeoutMs) > 30_000) throw new UsageError("--timeout can be at most 30000 ms. To wait longer, repeat the wait.");
      if (kinds[0] === "--load") return { name, load: oneOf(flag("--load"), ["load", "domcontentloaded", "networkidle"], usage), ...timeout };
      if (kinds[0]) return { name, [kinds[0].slice(2)]: flag(kinds[0]), ...timeout };
      if (/^\d+$/.test(first ?? "") && flags.has("--timeout")) throw usage();
      return /^\d+$/.test(first) ? { name, ms: Number(first) } : { name, ...target(), ...timeout };
    }
    case "screenshot": {
      const part = plain.length === 2 || "ref" in targetOf(first ?? "") ? { target: targetOf(first) } : undefined;
      if (part && given.full) throw new UsageError("Give an element or --full, not both.");
      const path = part ? second : first;
      const compare = flags.has("--compare") ? { compare: given.pathOf(flag("--compare")!) } : {};
      if (compare.compare && /^\.jpe?g$/i.test(extname(path ?? ""))) throw new UsageError("--compare needs a .png screenshot.");
      if (flags.has("--max-changed") && !compare.compare) throw new UsageError("--max-changed goes with --compare.");
      return { name, full: given.full, ...part, ...(path ? { path: given.pathOf(path) } : {}), ...compare, ...(flags.has("--max-changed") ? { maxChanged: numeric(flag("--max-changed")) } : {}) };
    }
    case "pdf": case "state save": case "state load": return { name, path: given.pathOf(first) };
    case "snapshot": return {
      name, interactive: flags.has("--interactive"), compact: flags.has("--compact"),
      ...(flags.has("--depth") ? { depth: numeric(flag("--depth")) } : {}),
      ...(flags.has("--selector") ? { target: targetOf(flag("--selector")!) } : {}),
    };
    case "eval": return { name, script: plain.join(" ") };
    case "film": {
      const [ms, frames] = ["--for", "--frames"].map((name) => flags.has(name) ? numeric(flag(name)) : undefined);
      try {
        checkFilm({ ms, frames });
      } catch (error) {
        throw new UsageError((error as Error).message);
      }
      if (first && extname(first).toLowerCase() !== ".png") throw new UsageError("A film is saved as a .png picture.");
      return { name, ...(first ? { path: given.pathOf(first) } : {}), ...(flags.has("--click") ? { target: targetOf(flag("--click")!) } : {}), ...(ms === undefined ? {} : { ms }), ...(frames === undefined ? {} : { frames }) };
    }
    case "speed": return { name, strict: flags.has("--strict") };
    case "accessibility": case "layout": return { name, strict: flags.has("--strict"), ...(first === undefined ? {} : target()) };
    case "find": return findOf(plain, flag("--name"), flags.has("--exact"), usage);
    case "close": return { name, all: flags.has("--all") };
    case "console": case "errors": return { name, clear: flags.has("--clear") };
    case "network route": return { name, url: first, abort: flags.has("--abort"), ...(flags.has("--body") ? { body: flag("--body") } : {}), ...(flags.has("--status") ? { status: numeric(flag("--status")) } : {}), ...(flags.has("--content-type") ? { contentType: flag("--content-type") } : {}) };
    case "network unroute": return { name, url: first };
    case "network requests": return { name, clear: flags.has("--clear"), failed: flags.has("--failed"), filter: flag("--filter") };
    case "downloads": return { name, id: first };
    case "network get": return { name, id: first, secrets: flags.has("--secrets") };
    case "cookies set":
      if ((flags.has("--path") && !flags.has("--domain")) || (flags.has("--url") && flags.has("--domain"))) throw new UsageError("Name the cookie's site with --url, or with --domain and --path.");
      return { name, cookie: {
        name: first, value: second,
        ...(flags.has("--url") ? { url: flag("--url") } : {}),
        ...(flags.has("--domain") ? { domain: flag("--domain"), path: flag("--path") ?? "/" } : {}),
        ...(flags.has("--expires") ? { expires: numeric(flag("--expires")) } : {}),
        ...(flags.has("--http-only") ? { httpOnly: true } : {}),
        ...(flags.has("--secure") ? { secure: true } : {}),
        ...(flags.has("--same-site") ? { sameSite: oneOf(flag("--same-site"), ["Strict", "Lax", "None"], usage) } : {}),
      } };
    case "storage local": case "storage session": {
      const [op, key, value] = ["get", "set", "clear"].includes(first) ? plain : ["get", first];
      if (plain.length > (["get", "set", "clear"].includes(first) ? { get: 2, set: 3, clear: 1 }[op as "get"] : 1) || (op === "set" && value === undefined)) throw usage();
      return { name: "storage", area: name.slice(8), op, key, value };
    }
    case "set viewport": return { name, width: numeric(first), height: numeric(second) };
    case "set headers": return { name, headers: headersOf(first, "set headers") };
    case "set device": return { name, device: plain.join(" ") };
    case "set network": return { name, network: plain.join(" ") };
    case "set cpu": return { name, cpu: numeric(first) };
    case "set offline": return { name, offline: oneOf(first ?? "on", ["on", "off", "true", "false"], usage)!.match(/on|true/) !== null };
    case "set geo": return { name, latitude: numeric(first), longitude: numeric(second) };
    case "set media":
      for (const word of plain) oneOf(word, ["dark", "light", "reduced-motion"], usage);
      if (new Set(plain).size < plain.length || (plain.includes("dark") && plain.includes("light"))) throw usage();
      return { name, dark: plain.includes("dark"), light: plain.includes("light"), reducedMotion: plain.includes("reduced-motion") };
    case "mouse move": return { name, x: numeric(first), y: numeric(second) };
    case "mouse down": case "mouse up": return { name, button: oneOf(first ?? "left", ["left", "right", "middle"], usage) };
    case "mouse wheel": return { name, dy: numeric(first ?? "100"), dx: numeric(second ?? "0") };
    case "tab": return { name: "tab list" };
    case "tab new": return { name, ...(first ? { url: webAddress(first) } : {}) };
    case "tab close": return { name, ...(first !== undefined ? { index: numeric(first) } : {}) };
    case "tab switch": return { name, index: numeric(first) };
    case "dialog accept": return { name, text: first };
    case "cookies": return { name: "cookies get" };
    default: return { name };
  }
}

function runOf(words: string[], pathOf: (path: string) => string): Command {
  const usage = `Usage: z-agent-browser ${COMMANDS.run.usage}`;
  const inputs: Record<string, string> = {};
  const command: Command = { name: "run", inputs };
  for (let i = 0; i < words.length; i++) {
    if (words[i] === "--") {
      command.args = words.slice(i + 1);
      break;
    }
    const [, flag, inline] = /^--([a-z_][\w-]*)(?:=([^]*))?$/i.exec(words[i]) ?? [];
    if (!flag) {
      if (command.workflow !== undefined) throw new UsageError(`${words[i]} has no name. A script's own arguments go after --. ${usage}`);
      command.workflow = words[i];
      continue;
    }
    const known = { "allow-submits": "allowSubmits", continue: "continue", stop: "stop" }[flag];
    if (known) {
      if (inline !== undefined) throw new UsageError(`--${flag} takes no value. ${usage}`);
      command[known] = true;
      continue;
    }
    const value = inline ?? words[++i];
    if (value === undefined) throw new UsageError(`--${flag} needs a value. ${usage}`);
    if (flag === "until" || flag === "run") command[flag] = value;
    else if (flag === "cases") command.cases = pathOf(value);
    else if (flag === "from") {
      if (!/^\d+$/.test(value)) throw new UsageError("--from takes the number of a step.");
      command.from = Number(value);
    } else if (flag === "input") {
      const cut = value.indexOf("=");
      if (cut < 1) throw new UsageError("--input takes <name>=<value>.");
      inputs[value.slice(0, cut)] = value.slice(cut + 1);
    } else inputs[flag.replaceAll("-", "_")] = value;
  }
  const { workflow, cases, until } = command;
  const goesOn = command.continue === true || command.from !== undefined;
  if (workflow === undefined && (Object.keys(inputs).length > 0 || cases !== undefined)) throw new UsageError(`Name the workflow to run. ${usage}`);
  if (workflow !== undefined && (goesOn || command.stop || command.run !== undefined)) throw new UsageError("--continue, --from, --stop and --run are for a run that has begun, so give them without a workflow.");
  if (command.stop && goesOn) throw new UsageError("Give --stop or --continue, not both.");
  if (workflow === undefined && !goesOn && (until !== undefined || command.allowSubmits)) throw new UsageError("Add --continue to go on with the run.");
  if (cases !== undefined && until !== undefined) throw new UsageError("--until does not go with --cases, where each case has its own tab.");
  return command;
}

function oneOf(value: string | undefined, allowed: string[], usage: () => UsageError): string | undefined {
  if (value !== undefined && !allowed.includes(value)) throw usage();
  return value;
}

function findOf(plain: string[], accessibleName: string | undefined, exact: boolean, usage: () => UsageError): Command {
  const by = plain[0];
  if (!FIND_BY.includes(by)) throw new UsageError(`find needs one of: ${FIND_BY.join(", ")}.`);
  const index = by === "nth" ? Number(plain[1]) : by === "last" ? -1 : 0;
  const [value, action = "click", ...text] = plain.slice(by === "nth" ? 2 : 1);
  if (value === undefined || !Number.isInteger(index)) throw usage();
  if (!FIND_ACTIONS.includes(action)) throw new UsageError(`find can ${FIND_ACTIONS.join(", ")}, not "${action}".`);
  return { name: "find", by, value, index, action, text: text.join(" "), accessibleName, exact };
}
