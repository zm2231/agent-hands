import ast
import contextlib
import json
import os
import pathlib
import runpy
import sys
import time
import urllib.parse
import urllib.request

given = json.loads(os.environ["BROWSER_TABS_SCRIPT"])
file, line = given["file"], given.get("line")

try:
    from playwright._impl._browser_type import BrowserType
except ModuleNotFoundError:
    sys.exit(f"Playwright is not installed for {sys.executable}. Install it there, or write the script in JavaScript, which needs no install.")


class ScriptError(Exception):
    pass


APPLIED = {"viewport", "screen", "baseURL", "extraHTTPHeaders", "geolocation", "permissions", "offline", "colorScheme", "reducedMotion", "storageState", "acceptDownloads"}


async def target_of(page):
    cdp = await page.context.new_cdp_session(page)
    info = await cdp.send("Target.getTargetInfo")
    await cdp.detach()
    return info["targetInfo"]["targetId"]


async def join(kind):
    if kind.name != "chromium":
        raise ScriptError(f"This session is Chrome, not {kind.name}. Use chromium.")
    browser = await kind.connect_over_cdp(given["relay"])
    page = None
    for context in browser.contexts:
        for candidate in context.pages:
            if await target_of(candidate) == given["targetId"]:
                page = candidate
    if page is None:
        raise ScriptError("The tab this script was started in is gone.")
    context = page.context
    make_context, make_page, goto = browser.new_context, context.new_page, page.goto
    state = {"first": True, "given": False, "base": None}

    def based(url):
        return urllib.parse.urljoin(state["base"], url) if state["base"] else url

    async def new_context(**options):
        if not state["first"]:
            return await make_context(**options)
        state["first"] = False
        state["base"] = options.get("baseURL")
        await prepare(context, page, options)
        return context

    async def new_page(**options):
        return await (await new_context(**options)).new_page()

    async def first_page():
        if state["given"] or page.is_closed():
            return await make_page()
        state["given"] = True
        return page

    async def stay_open(*_, **__):
        pass

    browser.new_context, browser.new_page = new_context, new_page
    context.new_page, context.close = first_page, stay_open
    page.goto = lambda url, *rest, **options: goto(based(url), *rest, **options)
    return browser, context


async def prepare(context, page, options):
    options = {name: value for name, value in options.items() if value}
    if "viewport" in options:
        await page.set_viewport_size(options["viewport"])
    if "extraHTTPHeaders" in options:
        await context.set_extra_http_headers(options["extraHTTPHeaders"])
    if "permissions" in options:
        await context.grant_permissions(options["permissions"])
    if "geolocation" in options:
        await context.set_geolocation(options["geolocation"])
    if "offline" in options:
        await context.set_offline(True)
    if "colorScheme" in options or "reducedMotion" in options:
        await page.emulate_media(colorScheme=options.get("colorScheme"), reducedMotion=options.get("reducedMotion"))
    if "storageState" in options:
        state = options["storageState"]
        if not isinstance(state, dict):
            state = json.loads(pathlib.Path(state).read_text())
        await context.add_cookies(state.get("cookies", []))
        if state.get("origins"):
            await context.add_init_script(f"for (const {{ origin, localStorage: kept }} of {json.dumps(state['origins'])}) if (origin === location.origin) for (const {{ name, value }} of kept) if (localStorage.getItem(name) === null) localStorage.setItem(name, value);")
    left = [name for name, value in options.items() if name not in APPLIED and not (name == "deviceScaleFactor" and value == 1)]
    if left:
        print(f"Not applied, because the tab was already open: {', '.join(left)}.", file=sys.stderr)


async def launch(self, *_, **__):
    return (await join(self))[0]


async def launch_persistent_context(self, *_, **__):
    return (await join(self))[1]


BrowserType.launch = launch
BrowserType.launch_persistent_context = launch_persistent_context


def stopping(frame, event, _):
    if frame.f_code.co_filename != file:
        return None
    if event == "line" and frame.f_lineno == line:
        sys.settrace(None)
        with contextlib.suppress(OSError):
            urllib.request.urlopen(f"{given['control']}/stopped", timeout=1)
        while True:
            time.sleep(60)
    return stopping


def run(**names):
    sys.argv = [file, *given["args"]]
    sys.path.insert(0, os.path.dirname(file))
    if line:
        sys.settrace(stopping)
    runpy.run_path(file, init_globals=names, run_name="__main__")


source = pathlib.Path(file).read_text()
if line and not any(isinstance(node, ast.stmt) and node.lineno == line for node in ast.walk(ast.parse(source))):
    sys.exit(f"{os.path.basename(file)} cannot stop at line {line}: no statement begins there. Nothing was run.")
if "sync_playwright" in source or "async_playwright" in source:
    run()
else:
    from playwright.sync_api import sync_playwright

    with sync_playwright() as playwright:
        browser = playwright.chromium.launch()
        page = browser.new_page()
        run(playwright=playwright, browser=browser, context=page.context, page=page, request=page.context.request)
        browser.close()
