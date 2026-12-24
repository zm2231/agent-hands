import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Readable, Writable } from "node:stream";

const root = resolve(import.meta.dirname, "..");
const executable = process.env.CHROME_PATH ?? (process.platform === "darwin" ? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" : "google-chrome");

/** A private headless Chrome with the extension and its host, standing in for the user's own. */
export async function startExtensionChrome(url: string) {
  const dir = await mkdtemp(join(tmpdir(), "ah-chrome-"));
  const env = { AGENT_HANDS_BROWSER_BROKER_SOCKET: join(dir, "s"), AGENT_HANDS_BROWSER_CONTROLLER_DIR: join(dir, "c") };
  const hosts = join(dir, "p", "NativeMessagingHosts");
  const launcher = join(dir, "host.sh");
  const downloads = join(dir, "downloads");
  await mkdir(hosts, { recursive: true });
  await mkdir(downloads);
  await mkdir(join(dir, "p", "Default"));
  await writeFile(join(dir, "p", "Default", "Preferences"), JSON.stringify({ download: { default_directory: downloads, prompt_for_download: false } }));
  await writeFile(launcher, `#!/bin/sh\n${Object.entries(env).map(([key, value]) => `export ${key}='${value}'`).join("\n")}\nexec '${process.execPath}' '${root}/host/native-host.mjs'\n`, { mode: 0o755 });
  await writeFile(join(hosts, "com.zmerchant.agenthands.json"), JSON.stringify({ name: "com.zmerchant.agenthands", description: "test", path: launcher, type: "stdio", allowed_origins: ["chrome-extension://mbikofionjpmibfbijbpgninjpepblae/"] }));
  const chrome = spawn(executable, ["--headless=new", "--no-first-run", "--no-default-browser-check", ...(process.env.CI ? ["--no-sandbox"] : []), `--user-data-dir=${join(dir, "p")}`, "--remote-debugging-pipe", "--remote-debugging-port=0", "--enable-unsafe-extension-debugging", url], { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"] });
  const answered = once(chrome.stdio[4] as Readable, "data");
  (chrome.stdio[3] as Writable).write(`${JSON.stringify({ id: 1, method: "Extensions.loadUnpacked", params: { path: join(root, "extension") } })}\0`);
  const answer = String((await answered)[0]);
  if (!answer.includes('"result"')) throw new Error(`Chrome did not load the extension: ${answer}`);
  const [port, path] = (await readFile(join(dir, "p", "DevToolsActivePort"), "utf8")).split("\n");
  return {
    env,
    debugUrl: `ws://127.0.0.1:${port}${path}`,
    async stop() {
      const exited = once(chrome, "exit");
      chrome.kill("SIGKILL");
      await exited;
      await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    },
  };
}
