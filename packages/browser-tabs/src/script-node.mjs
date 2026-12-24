import { createHook } from 'node:async_hooks';
import { readFileSync, writeFileSync } from 'node:fs';
import module, { createRequire, register } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { initialize, stopAt } from './script-line.mjs';

const { file, args, line, control, relay, endpoint, targetId, test, reached } = JSON.parse(process.env.BROWSER_TABS_SCRIPT);
const PLAYWRIGHTS = ['@playwright/test', 'playwright', 'playwright-core'];
const APPLIED = new Set(['viewport', 'screen', 'baseURL', 'storageState', 'extraHTTPHeaders', 'geolocation', 'permissions', 'offline', 'colorScheme', 'reducedMotion', 'acceptDownloads']);
const USUAL = { deviceScaleFactor: 1, javaScriptEnabled: true, serviceWorkers: 'allow', locale: 'en-US' };
const { registerHooks } = module;
if (!registerHooks) throw new Error(`Scripts need Node 22.15 or later; this is ${process.version}.`);
const own = createRequire(import.meta.url);
const theirs = createRequire(file);

const found = PLAYWRIGHTS.flatMap(name => {
  try {
    return [theirs(name)];
  } catch (error) {
    if (error.code === 'MODULE_NOT_FOUND' || error.code === 'ERR_MODULE_NOT_FOUND') return [];
    throw error;
  }
});
const mine = relay && found[0] ? found[0] : own('playwright-core');
const launchers = new Set();
const sessions = new Map();
const joined = [];
let joining = 0;

// Each copy of Playwright that the script loads joins on its own, since one copy's
// expect does not know another copy's page.
const opened = async (chromium = mine.chromium) => {
  const known = await sessions.get(chromium);
  if (!known?.browser.isConnected()) {
    joining++;
    sessions.set(chromium, join(chromium).then(one => {
      joined.push(one);
      return one;
    }).finally(() => { joining--; }));
  }
  return sessions.get(chromium);
};

async function targetOf(page) {
  const cdp = await page.context().newCDPSession(page);
  const { targetInfo } = await cdp.send('Target.getTargetInfo');
  await cdp.detach();
  return targetInfo.targetId;
}

async function join(chromium) {
  const browser = await (relay ? chromium.connectOverCDP(relay) : chromium.connect(endpoint));
  let page;
  for (const candidate of browser.contexts().flatMap(context => context.pages())) {
    if (await targetOf(candidate).catch(() => '') === targetId) page = candidate;
  }
  if (!page) throw new Error('The tab this script was started in is gone.');
  const context = page.context();
  const { newContext } = browser;
  const { newPage } = context;
  let first = true;
  let given = false;
  let base;
  const based = one => {
    const { goto } = one;
    one.goto = (url, options) => goto.call(one, base ? new URL(url, base).href : url, options);
    return one;
  };
  based(page);
  context.newPage = async () => {
    if (launchers.has(chromium) && !given && !page.isClosed()) {
      given = true;
      return page;
    }
    const made = based(await newPage.call(context));
    ours.add(made);
    return made;
  };
  context.close = async () => {};
  // The user's Chrome is one context, which also holds the tabs of other agents.
  const ours = new Set([page]);
  if (endpoint) {
    const { pages } = context;
    context.pages = () => pages.call(context).filter(one => ours.has(one));
    page.on('popup', one => ours.add(one));
  }
  if (relay) {
    browser.newContext = async (given = {}) => {
      if (!first || !launchers.has(chromium)) return newContext.call(browser, given);
      const options = { ...given };
      await browser._instrumentation?.runBeforeCreateBrowserContext?.(options);
      for (const [name, value] of Object.entries(browser._browserType?._playwright?._defaultContextOptions ?? browser._browserType?._defaultContextOptions ?? {})) options[name] ??= value;
      first = false;
      base = options.baseURL;
      if (base && context._options) context._options.baseURL = base;
      await prepare(context, page, options);
      return context;
    };
    browser.newPage = async options => (await browser.newContext(options)).newPage();
  }
  return { browser, context, page };
}

async function prepare(context, page, options) {
  const { viewport, storageState, extraHTTPHeaders, geolocation, permissions, offline, colorScheme, reducedMotion } = options;
  if (viewport) await page.setViewportSize(viewport);
  if (extraHTTPHeaders) await context.setExtraHTTPHeaders(extraHTTPHeaders);
  if (permissions) await context.grantPermissions(permissions);
  if (geolocation) await context.setGeolocation(geolocation);
  if (offline) await context.setOffline(true);
  if (colorScheme || reducedMotion) await page.emulateMedia({ colorScheme, reducedMotion });
  if (storageState) {
    const { cookies = [], origins = [] } = typeof storageState === 'string' ? JSON.parse(readFileSync(storageState, 'utf8')) : storageState;
    await context.addCookies(cookies);
    if (origins.length > 0) await context.addInitScript(all => {
      const kept = all.find(({ origin }) => origin === location.origin);
      for (const { name, value } of kept?.localStorage ?? []) if (localStorage.getItem(name) === null) localStorage.setItem(name, value);
    }, origins);
  }
  const left = Object.keys(options).filter(name => !APPLIED.has(name) && options[name] && options[name] !== USUAL[name] && !(name === 'userAgent' && !options[name].includes('Mobile')));
  if (left.length > 0) console.error(`Not applied, because the tab was already open: ${left.join(', ')}.`);
}

function redirect({ chromium }) {
  const type = Object.getPrototypeOf(chromium);
  const start = async (kind, pick) => {
    if (!relay) throw new Error("In the user's Chrome a script works in the tab it is given: use page, and leave out launch and close.");
    if (kind.name() !== 'chromium') throw new Error(`This session is Chrome, not ${kind.name()}. For a test, pass its Chromium project, such as --project=chromium.`);
    launchers.add(kind);
    // A copy with no dialog listener would dismiss dialogs before the script's own copy sees them.
    if (kind !== mine.chromium && sessions.has(mine.chromium)) (await opened()).page.on('dialog', () => {});
    return pick(await opened(kind));
  };
  type.launch = function () { return start(this, ({ browser }) => browser); };
  type.launchPersistentContext = function () { return start(this, ({ context }) => context); };
}

if (!reached) for (const copy of [...found, mine]) redirect(copy);

globalThis.__stopHere = () => {
  if (reached) {
    writeFileSync(reached, '');
    process.exit();
  }
  setInterval(() => {}, 60_000);
  fetch(`${control}/stopped`).catch(() => {});
  return new Promise(() => {});
};

if (line && test) {
  initialize({ file, line });
  register(new URL('script-line.mjs', import.meta.url), { data: { file, line } });
} else if (line) {
  registerHooks({
    load(url, context, next) {
      const loaded = next(url, context);
      if (url.split('?')[0] !== pathToFileURL(file).href) return loaded;
      return { ...loaded, source: stopAt(line, String(loaded.source ?? readFileSync(file, 'utf8'))) };
    },
  });
}

// Playwright keeps timers of its own while it is connected, so only the script's count.
function scriptTimers() {
  const live = new Map();
  createHook({
    init(id, type, _, timer) {
      if (type !== 'Timeout') return;
      const caller = new Error().stack.split('\n').slice(2).find(one => !one.includes('node:'));
      if (!caller || !/\/playwright(-core)?\//.test(caller) && !caller.includes(import.meta.url)) live.set(id, timer);
    },
    destroy: id => live.delete(id),
  }).enable();
  return () => [...live.values()].some(timer => timer.hasRef());
}

if (!test) {
  const waiting = scriptTimers();
  const copies = new Set();
  registerHooks({
    resolve(name, context, next) {
      try {
        const resolved = next(name, context);
        const [, folder] = /^(file:.*\/(?:@playwright\/test|playwright(?:-core)?)\/)index\.m?js$/.exec(resolved.url) ?? [];
        if (folder && !copies.has(folder)) {
          copies.add(folder);
          redirect(own(fileURLToPath(`${folder}index.js`)));
        }
        return resolved;
      } catch (error) {
        if (!PLAYWRIGHTS.slice(1).includes(name)) throw error;
        return next(context.conditions.includes('import') ? import.meta.resolve('playwright-core') : pathToFileURL(own.resolve('playwright-core')).href, context);
      }
    },
  });
  const { browser, context, page } = await opened();
  Object.assign(globalThis, { browser, context, page, request: context.request });
  process.argv = [process.argv[0], file, ...args];
  const { default: main } = await import(pathToFileURL(file).href);
  if (typeof main === 'function') {
    const value = await main({ browser, context, page, request: context.request, args });
    if (value !== undefined) console.log(typeof value === 'string' ? value : JSON.stringify(value));
  }
  // An async main nobody awaits is still running here, and only its calls show it.
  const connected = () => joining > 0 || joined.some(one => one.browser.isConnected());
  const busy = () => joining > 0 || joined.some(one => one.page._connection?._callbacks?.size > 0) || waiting() || process.getActiveResourcesInfo().some(kind => /^(Immediate|FSReq|Process|TCPConnect|HTTP)/.test(kind));
  for (let quiet = 0; quiet < 3 && connected(); quiet = busy() ? 0 : quiet + 1) await new Promise(resolve => setTimeout(resolve, 20));
  for (const one of joined) await one.browser.close();
}
