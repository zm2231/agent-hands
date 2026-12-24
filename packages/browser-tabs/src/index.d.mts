import type { Browser as PlaywrightBrowser, BrowserContext, BrowserContextOptions, Locator, Page } from 'playwright-core';

export interface BrowserSource {
  readonly browser: PlaywrightBrowser | null;
  launch(): Promise<void>;
}

export type FailureCode =
  | 'invalid' | 'not_found' | 'stale_ref' | 'dialog_open' | 'no_dialog'
  | 'action_failed' | 'evaluate_failed' | 'navigation_failed' | 'timeout' | 'too_large';

export interface TabState {
  tab: string;
  url: string;
  title: string;
  dialog?: { type: string; message: string };
}

export interface Paged {
  file?: string;
  bytes?: number;
  lines?: number;
  truncated?: boolean;
  full?: string;
}

/** `settled` is present and false when the page was still changing or loading after two seconds. `opened` lists the first ten tabs the page opened, and `openedMore` counts the rest. */
export type Landed = TabState & { settled?: false; opened?: Array<{ tab: string; url: string }>; openedMore?: number; downloads?: Download[] };
/** `file` and `bytes` are present once `state` is done, and `error` when it failed. */
export type Download = { id: string; name: string; url: string; state: 'running' | 'done' | 'failed'; file?: string; bytes?: number; error?: string; limit?: 'file' | 'owner' | 'off' };
/** The most one file and all of an owner's kept files may take, in bytes. */
export type DownloadLimits = { fileBytes?: number; ownerBytes?: number };
/** `status` is present when the server answered the page with an HTTP error, 400 or above. */
export type Reached = Landed & { status?: number };
export type Outcome = (Landed & { closed?: undefined }) | { tab: string; closed: true };

export interface OwnedTab {
  owner: string;
  tab: string;
}

export interface Limited extends OwnedTab {
  /** Most bytes the encoded result may take, at least 2048. The rest is in `file`. */
  limit: number;
}

export interface Part {
  ref?: string;
  selector?: string;
}

export type ActionKind = 'click' | 'type' | 'select' | 'hover' | 'drag' | 'press' | 'upload';

/** Give `ref` or `selector`; click and hover also take `x` and `y` in CSS pixels, and type and press without an element go to the focused one. */
export interface Action extends OwnedTab, Part {
  kind: ActionKind;
  x?: number;
  y?: number;
  target?: string;
  text?: string;
  key?: string;
  values?: string[];
  files?: string[];
}

/** Installed Google Chrome with a temporary profile, headless unless `headless` is false. It ends with this process, even when that crashes. */
export class Chrome implements BrowserSource {
  /** `scripts` gives Chrome a local address, which `Tabs.runFile` needs for Python scripts and Playwright tests. `dir` is a private folder this Chrome may create and remove. `disconnected` runs when Chrome stops by itself. */
  constructor(options: { dir: string; executablePath?: string; headless?: boolean; args?: string[]; scripts?: boolean; disconnected?: () => void });
  readonly browser: PlaywrightBrowser | null;
  launch(): Promise<void>;
  /** Ends this Chrome, killing it when it does not answer for 10 seconds. */
  close(): Promise<void>;
}

/** Joins a running browser at its DevTools address. Every owner shares its one context. */
export function connect(url: string): Promise<{ browser: PlaywrightBrowser; context: BrowserContext; source: BrowserSource }>;

export class Tabs {
  /** `context` gives the Playwright options for an owner's context, and `prepare` runs on it before its first tab opens. A dialog `answer` returns a reply for is answered at once instead of staying open. `downloads` limits what tabs opened here may save: one that goes over is cancelled, its file deleted, and `limit` says which it hit. False turns downloads off. Claimed tabs and scripts from `runFile` that open their own context are not limited. */
  constructor(options: { browser: BrowserSource; output: Output; context?: (owner: string) => BrowserContextOptions; prepare?: (owner: string, context: BrowserContext) => void | Promise<void>; answer?: (owner: string, dialog: { type: string; message: string }) => { accept: boolean; text?: string } | undefined; downloads?: DownloadLimits | false });
  open(params: { owner: string; url?: string }): Promise<Reached>;
  /** Takes over a page that is already open, such as one of the user's own. */
  claim(params: { owner: string; page: Page }): Promise<TabState>;
  page(params: OwnedTab): Page;
  /** Drops a tab and leaves its page open. */
  release(params: OwnedTab): Promise<void>;
  navigate(params: OwnedTab & { url: string }): Promise<Reached>;
  snapshot(params: Limited & Part & { depth?: number; interactive?: boolean }): Promise<TabState & Paged & { snapshot?: string }>;
  text(params: Limited & Part & { scroll?: boolean }): Promise<TabState & Paged & { text?: string; loaded?: { complete: boolean; idle: boolean; scrollHeight: number } }>;
  links(params: Limited & Part): Promise<TabState & Paged & { links?: string }>;
  /** With `json`, `result` is JSON, so a string comes back quoted. For a value JSON has no form for, such as undefined or a function, it is the bare word `undefined`. */
  evaluate(params: Limited & { expression: string; ref?: string; selector?: string; timeoutMs?: number; json?: boolean }): Promise<TabState & Paged & { result?: string }>;
  console(params: Limited & { errors?: boolean; clear?: boolean }): Promise<TabState & Paged & { console: string; entries: number; dropped?: number }>;
  /** The page's latest 500 requests since this tab was opened or claimed, one per line with its id. `failed` keeps those that failed or were answered with an error. */
  requests(params: Limited & { filter?: string; failed?: boolean; clear?: boolean }): Promise<TabState & Paged & { requests: string; entries: number; dropped?: number }>;
  /** Tells a tab of a download its browser saved itself. Call it again with the same id as the download ends. */
  report(params: OwnedTab & { download: Download }): void;
  /** With `id`, waits up to 30 seconds for that download. */
  downloads(params: OwnedTab & { id?: string }): Promise<{ tab: string; downloads: Download[] }>;
  /** One request with its headers and response body. Cookie, authorization and token headers show only their length unless `secrets` is true. A body that is not text is only in `file`, and `missing` says why there is none. */
  request(params: Limited & { id: string; secrets?: boolean }): Promise<TabState & Paged & { request: string; requestFile?: string; body?: string; missing?: string }>;
  /** `scale` css gives one image pixel per CSS pixel on a high-density screen. */
  screenshot(params: OwnedTab & Part & { fullPage?: boolean; scale?: 'css' | 'device'; type?: 'png' | 'jpeg' }): Promise<TabState & { file?: string; bytes?: number; width?: number; height?: number }>;
  /** PNG pictures of the part in view at even steps over `ms`, small enough to lay side by side. An element given by `ref` or `selector` is clicked after the first, once it can be. `at` is when a picture arrived. A page that changes can leave only the first. */
  film(params: OwnedTab & Part & { ms?: number; frames?: number }): Promise<Outcome & { frames: { at: number; image: Buffer }[] }>;
  scroll(params: OwnedTab & { to?: 'top' | 'bottom'; by?: number; ref?: string; selector?: string; idle?: boolean }): Promise<TabState & { moved?: boolean; inView?: boolean; scroller?: 'page' | 'element'; scrollTop?: number; scrollHeight?: number; clientHeight?: number; atEnd?: boolean; idle?: boolean }>;
  act(params: Action): Promise<Outcome>;
  /** Runs `work` on the Playwright page with act's dialog and error handling. `refs` must still match. With `settle`, it returns once the page has settled. With `leaves`, a script that holds the page is stopped first. */
  use<T>(params: OwnedTab & { refs?: string[]; settle?: boolean; leaves?: boolean; timeoutMs?: number }, work: (page: Page, element: (ref: string) => Locator) => Promise<T>): Promise<Outcome & { value?: T }>;
  /** Runs a script file in its own process with this tab as its `page`. `untilLine` stops it before that line and leaves the tab as it is. `ran.ended` says why it was ended early. */
  runFile(params: OwnedTab & { file: string; args?: string[]; untilLine?: number; timeoutMs: number; cwd?: string; env?: Record<string, string | undefined>; signal?: AbortSignal }): Promise<Outcome & { ran: { output: string; code: number | null; ended?: 'stopped' | 'timeout' | 'aborted' } }>;
  dismiss(params: OwnedTab): Promise<TabState & { dismissed?: boolean; by?: string; detail?: string; open?: number }>;
  wait(params: OwnedTab & { text?: string; ref?: string; selector?: string; expression?: string; url?: string; idle?: boolean; ms?: number; timeoutMs?: number }): Promise<TabState>;
  dialog(params: OwnedTab & { accept?: boolean; text?: string }): Promise<Outcome>;
  resize(params: OwnedTab & { width: number; height: number }): Promise<TabState>;
  /** Acts as a named phone or tablet (size, touch, pixel density, user agent), on a slow network (3g, slow 4g, fast 4g, offline) or a slower processor. "none" ends a device or network, and cpu 1 is full speed. Clicks become taps. A pop-up has the settings before its first action, but its own first request leaves without them. */
  emulate(params: OwnedTab & { device?: string; network?: string; cpu?: number }): Promise<TabState & { device?: string; viewport?: { width: number; height: number }; network?: string; cpu?: number }>;
  list(params: { owner: string }): Promise<{ tabs: TabState[] }>;
  /** Fails with `timeout` when the browser has not confirmed it within 12 seconds; the tab stays listed, so call it again. */
  close(params: OwnedTab): Promise<{ closed: string[] }>;
  /** Drops the owner's tabs and saved files at once. Fails with `timeout` when the browser has not confirmed it within 12 seconds; calling it again waits for the same close. */
  closeOwner(params: { owner: string }): Promise<{ closed: string[] }>;
  /** Drops every tab and saved file. Call it when the browser disconnects. */
  forget(): void;
}

export class Output {
  constructor(root: string, ownerBytes?: number);
  dir(owner: string): string;
  write(owner: string, stem: string, extension: string, data: string | Buffer): string;
  removeOwner(owner: string): void;
  clear(): void;
}

export function interactiveLines(tree: string): string;
export function encodedBytes(text: string): number;
export function clipText(text: string, budget: number): string;
export function excerpt(text: string, budget: number): { text: string; truncated: boolean };
