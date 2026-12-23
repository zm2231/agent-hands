import type { Browser as PlaywrightBrowser } from 'playwright-core';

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
export type Landed = TabState & { settled?: false; opened?: Array<{ tab: string; url: string }>; openedMore?: number };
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

/** Installed Google Chrome, headless with a temporary profile. It ends with this process, even when that crashes. */
export class Chrome implements BrowserSource {
  /** `dir` is a private folder this Chrome may create and remove. `disconnected` runs when Chrome stops by itself. */
  constructor(options: { dir: string; executablePath?: string; disconnected?: () => void });
  readonly browser: PlaywrightBrowser | null;
  launch(): Promise<void>;
  close(): Promise<void>;
}

export class Tabs {
  constructor(options: { browser: BrowserSource; output: Output });
  open(params: { owner: string; url?: string }): Promise<Landed>;
  navigate(params: OwnedTab & { url: string }): Promise<Landed>;
  snapshot(params: Limited & Part & { depth?: number; interactive?: boolean }): Promise<TabState & Paged & { snapshot?: string }>;
  text(params: Limited & Part & { scroll?: boolean }): Promise<TabState & Paged & { text?: string; loaded?: { complete: boolean; idle: boolean; scrollHeight: number } }>;
  links(params: Limited & Part): Promise<TabState & Paged & { links?: string }>;
  evaluate(params: Limited & { expression: string; ref?: string; timeoutMs?: number }): Promise<TabState & Paged & { result?: string }>;
  console(params: Limited & { errors?: boolean; clear?: boolean }): Promise<TabState & Paged & { console: string; entries: number; dropped?: number }>;
  screenshot(params: OwnedTab & Part & { fullPage?: boolean }): Promise<TabState & { file?: string; bytes?: number; width?: number; height?: number }>;
  scroll(params: OwnedTab & { to?: 'top' | 'bottom'; by?: number; ref?: string; idle?: boolean }): Promise<TabState & { moved?: boolean; inView?: boolean; scroller?: 'page' | 'element'; scrollTop?: number; scrollHeight?: number; clientHeight?: number; atEnd?: boolean; idle?: boolean }>;
  act(params: Action): Promise<Outcome>;
  dismiss(params: OwnedTab): Promise<TabState & { dismissed?: boolean; by?: string; detail?: string; open?: number }>;
  wait(params: OwnedTab & { text?: string; ref?: string; selector?: string; expression?: string; url?: string; idle?: boolean; ms?: number; timeoutMs?: number }): Promise<TabState>;
  dialog(params: OwnedTab & { accept?: boolean; text?: string }): Promise<Outcome>;
  resize(params: OwnedTab & { width: number; height: number }): Promise<TabState>;
  list(params: { owner: string }): Promise<{ tabs: TabState[] }>;
  close(params: OwnedTab): Promise<{ closed: string[] }>;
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
