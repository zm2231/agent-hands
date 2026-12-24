import { readFileSync } from 'node:fs';
import { createRequire, register, registerHooks } from 'node:module';
import { pathToFileURL } from 'node:url';
import { initialize, stopAt } from './script-line.mjs';

const { file, args, line, control, relay, endpoint, targetId, test } = JSON.parse(process.env.BROWSER_TABS_SCRIPT);
const PLAYWRIGHTS = ['@playwright/test', 'playwright', 'playwright-core'];
const APPLIED = new Set(['viewport', 'screen', 'baseURL', 'storageState', 'extraHTTPHeaders', 'geolocation', 'permissions', 'offline', 'colorScheme', 'reducedMotion', 'acceptDownloads']);
const USUAL = { deviceScaleFactor: 1, javaScriptEnabled: true, serviceWorkers: 'allow', locale: 'en-US' };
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
const { connect, connectOverCDP } = mine.chromium;

let session;
const opened = async () => {
  if (session && !(await session).browser.isConnected()) session = undefined;
  return session ??= join();
};

async function targetOf(page) {
  const cdp = await page.context().newCDPSession(page);
  const { targetInfo } = await cdp.send('Target.getTargetInfo');
  await cdp.detach();
  return targetInfo.targetId;
}

async function join() {
  const browser = await (relay ? connectOverCDP.call(mine.chromium, relay) : connect.call(mine.chromium, endpoint));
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
    if (given || page.isClosed()) return based(await newPage.call(context));
    given = true;
    return page;
  };
  context.close = async () => {};
  if (relay) {
    browser.newContext = async (given = {}) => {
      if (!first) return newContext.call(browser, given);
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

for (const { chromium } of [...found, { chromium: mine.chromium }]) {
  const type = Object.getPrototypeOf(chromium);
  const start = async (kind, pick) => {
    if (!relay) throw new Error("In the user's Chrome a script works in the tab it is given: use page, and leave out launch and close.");
    if (kind.name() !== 'chromium') throw new Error(`This session is Chrome, not ${kind.name()}. For a test, pass its Chromium project, such as --project=chromium.`);
    return pick(await opened());
  };
  type.launch = function () { return start(this, ({ browser }) => browser); };
  type.launchPersistentContext = function () { return start(this, ({ context }) => context); };
}

globalThis.__stopHere = () => {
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

if (!test) {
  registerHooks({
    resolve(name, context, next) {
      try {
        return next(name, context);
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
  const calls = page._connection?._callbacks;
  const busy = () => calls?.size > 0 || process.getActiveResourcesInfo().some(kind => /^(Timeout|Immediate|FSReq|Process|TCPConnect|HTTP)/.test(kind));
  for (let quiet = 0; quiet < 3 && browser.isConnected(); quiet = busy() ? 0 : quiet + 1) await new Promise(resolve => setTimeout(resolve, 20));
  await browser.close();
}
