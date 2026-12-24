import type { Download } from "@zmerchant/browser-tabs";
import { describeDownload } from "../browser/snapshot.js";
import type { Command } from "./args.js";

type Data = Record<string, any>;

const list = (lines: string[], none: string) => lines.length > 0 ? lines.join("\n") : none;
const asText = (value: unknown) => typeof value === "string" ? value : value === null || value === undefined ? "" : JSON.stringify(value, null, 2);

const from = ({ at, page }: Data) => at || page ? ` (${at || page})` : "";

function byPage(entries: Data[], line: (entry: Data) => string): string[] {
  const several = new Set(entries.map(({ page }) => page)).size > 1;
  return entries.flatMap((entry, index) => [...(several && entry.page !== entries[index - 1]?.page ? [`On ${entry.page || "a closed page"}:`] : []), line(entry)]);
}

function problemLines(kind: string, { problems }: Data): string[] {
  if (problems.length === 0) return [`✓ No ${kind} problems`];
  return problems.map(({ problem, element, selector, box, detail }: Data) => `✗ ${problem}${element ? `: ${element}${box ? `, ${box}` : ""}${selector ? `\n  ${selector}` : ""}` : ""}${detail ? `\n  ${detail}` : ""}`);
}

export function print(command: Command, data: Data, session: string): string {
  switch (command.name) {
    case "open": case "back": case "forward": case "reload": case "tab new": case "tab switch": case "tab close":
      return `✓ ${data.title || "(no title)"}\n  ${data.url}`;
    case "state load": return data.url ? `✓ State loaded\n  ${data.url}` : "✓ State loaded. Next: z-agent-browser open <url>";
    case "snapshot": return data.snapshot || "(empty page)";
    case "eval": return data.done ? "✓ Done" : JSON.stringify(data.result, null, 2);
    case "screenshot": return [
      `✓ Screenshot saved to ${data.path}`,
      ...(data.changed_percent === undefined ? [] : [data.changed_percent === 0 ? "  Nothing changed" : `  ${data.changed_percent}% changed${data.before_size ? `, and the size went from ${data.before_size} to ${data.after_size}` : ""}. Marked: ${data.marked_file}`]),
      ...(data.areas ?? []).map((area: Data) => `  ${area.width}x${area.height} at ${area.x},${area.y}`),
      ...(data.more_areas ? [`  and ${data.more_areas} smaller areas`] : []),
    ].join("\n");
    case "film": return data.times.length === 1 ? `✓ 1 picture, saved to ${data.path}\n  The page changed before another could be taken` : `✓ ${data.times.length} pictures over ${(data.times.at(-1) / 1000).toFixed(1)} s, saved to ${data.path}\n  ${data.still_after_ms === undefined ? "Still moving at the end" : `Nothing moved after ${(data.still_after_ms / 1000).toFixed(2)} s`}`;
    case "accessibility": return [
      ...problemLines("accessibility", data),
      ...(data.more_problems ? [`and ${data.more_problems} more`] : []),
      ...(data.undecided ? [`For a person to judge: ${data.undecided.join("; ")}`] : []),
      ...(data.frames_not_checked ? [`${data.frames_not_checked} embedded pages were not checked`] : []),
    ].join("\n");
    case "speed": return [
      ...[["Server answered", "first_byte_ms"], ["First content", "first_paint_ms"], ["Main content", "main_content_ms"], ["Loaded", "loaded_ms"], ["Blocked by scripts", "blocked_ms"]].flatMap(([label, key]) => data[key] === undefined ? [] : [`${label}: ${(data[key] / 1000).toFixed(2)} s`]),
      `Layout shift: ${data.layout_shift}`,
      `Requests: ${data.requests}${data.more_requests ? " or more" : ""}, ${data.downloaded_kb} kB${data.sizes_unknown ? `, without ${data.sizes_unknown} from other sites that do not give their size` : ""}`,
      ...problemLines("speed", data),
      ...(data.not_measured ? [data.not_measured] : []),
    ].join("\n");
    case "layout": return [
      ...(data.element ? [`${data.element}, ${data.box}`, ...Object.entries(data.styles).map(([name, value]) => `  ${name}: ${value}`)] : []),
      ...problemLines("layout", data),
      ...(data.shortened ? [`Shortened with … on purpose: ${data.shortened.join(", ")}${data.more_shortened ? ` and ${data.more_shortened} more` : ""}`] : []),
      ...(data.hidden ? [`Hidden entirely, as closed menus are: ${data.hidden.join(", ")}${data.more_hidden ? ` and ${data.more_hidden} more` : ""}`] : []),
      ...(data.more_problems ? [`and ${data.more_problems} more`] : []),
      ...(data.frames_not_checked ? [`${data.frames_not_checked} embedded pages were not checked`] : []),
    ].join("\n");
    case "set device": case "set network": case "set cpu": return `✓ ${[
      data.device && `${data.device}, ${data.viewport.width}x${data.viewport.height}`, data.network && `network ${data.network}`, data.cpu && `processor ${data.cpu} times slower`,
    ].filter(Boolean).join("; ") || "Back to a normal desktop page"}`;
    case "pdf": return `✓ PDF saved to ${data.path}`;
    case "state save": return `✓ State saved to ${data.path}`;
    case "get text": return data.text;
    case "find": return data.text ?? "✓ Done";
    case "get html": return data.html;
    case "get value": case "get attr": return asText(data.value);
    case "get box": return data.box ? JSON.stringify(data.box, null, 2) : "null";
    case "get count": return String(data.count);
    case "get url": return data.url;
    case "get title": return data.title;
    case "is visible": return String(data.visible);
    case "is enabled": return String(data.enabled);
    case "is checked": return String(data.checked);
    case "console": return list(byPage(data.messages, (entry) => `[${entry.type}] ${entry.text}${from(entry)}`), "No console messages");
    case "errors": return list(byPage(data.errors, (entry) => `✗ ${entry.message}${from(entry)}`), "No page errors");
    case "cookies get": return list(data.cookies.map((cookie: Data) => `${cookie.name}=${cookie.value}`), "No cookies");
    case "storage":
      if (data.done) return "✓ Done";
      return typeof data.result === "object" && data.result ? list(Object.entries(data.result).map(([key, value]) => `${key}: ${value}`), "Storage is empty") : asText(data.result);
    case "downloads": return list((data.downloads as Download[]).map(describeDownload), "No downloads");
    case "network requests": return list(data.requests, "No requests");
    case "network get": return `${data.request}\n\n${data.requestPath ? `All of the request is in ${data.requestPath}\n\n` : ""}${data.missing ?? (data.path ? `Response body saved to ${data.path} (${data.bytes} bytes)` : `Response body:\n${data.body}`)}`;
    case "tab list": return list(data.tabs.map((tab: Data) => `${tab.active ? "→" : " "} [${tab.index}] ${tab.title || "(no title)"} - ${tab.url}`), "No tabs");
    case "session": return session;
    case "session list": return list(data.sessions.map((name: string) => `${name === session ? "→" : " "} ${name}`), "No open sessions");
    case "start": return `✓ Browser started (${kind(data)})`;
    case "status": return data.launched ? `✓ Browser running (${kind(data)})` : "○ Browser not running";
    case "close": return data.closed ? "✓ Browser closed" : data.running ? `○ Session "${session}" was not open` : "○ Browser not running";
    case "run": return data.text;
    case "workflows": return list(data.workflows.map((entry: Data) => entry.problem ? `✗ ${entry.name}: ${entry.problem}` : `${entry.name}${entry.inputs.length > 0 ? ` (${entry.inputs.join(", ")})` : ""}, ${entry.steps} steps${entry.description ? `: ${entry.description}` : ""}`), `No workflows in ${data.folder}`);
    case "install": return "✓ Nothing to install: it runs on Google Chrome";
    default: return "✓ Done";
  }
}

function kind({ headless, stealth }: Data): string {
  return `${headless ? "headless" : "headed"}${stealth ? " + stealth" : ""}`;
}
