// help action.

export function helpAction(): Record<string, unknown> {
  return {
    input: "JSON object with an action field.",
    actions: {
      help: {},
      start: {},
      tabs: { query: "string?", offset: "int?" },
      open: { ref_id: "string?", url: "string?", lineno: "int?", response_length: "short|medium|long?" },
      find: { ref_id: "string", pattern: "string", lineno: "int?", response_length: "short|medium|long?" },
      navigate: { ref_id: "string", url: "string" },
      text: { ref_id: "string", ref: "string?", selector: "string?" },
      links: { ref_id: "string", ref: "string?", selector: "string?" },
      html: { ref_id: "string", ref: "string?", selector: "string?" },
      screenshot: { ref_id: "string", ref: "string?", selector: "string?", full_page: "bool?" },
      "click, hover": { ref_id: "string", ref: "string?", selector: "string?", x: "number?", y: "number?" },
      type: { ref_id: "string", ref: "string?", selector: "string?", text: "string, replaces what the field holds; with no element it is added at the focus" },
      press_key: { ref_id: "string", key: "string", ref: "string?", selector: "string?" },
      select: { ref_id: "string", ref: "string?", selector: "string?", values: "string[]" },
      drag: { ref_id: "string", ref: "string?", selector: "string?", target: "string, a ref or selector" },
      upload: { ref_id: "string", ref: "string?", selector: "string?", files: "string[], absolute paths" },
      scroll: { ref_id: "string", to: "top|bottom?", by: "number? of pixels", ref: "string?", selector: "string?" },
      wait: { ref_id: "string", one_of: "text, ref, selector, expression, url (part of it) or ms", timeout_ms: "int?" },
      evaluate: { ref_id: "string", expression: "string, or a function of the element when one is named", ref: "string?", selector: "string?", timeout_ms: "int?" },
      console: { ref_id: "string", errors: "bool? for errors only", clear: "bool?" },
      dialog: { ref_id: "string", accept: "bool", text: "string? for a prompt" },
      resize: { ref_id: "string", width: "int", height: "int" },
      network: { ref_id: "string" },
      load_all: { ref_id: "string", selector: "string", interval_ms: "int?" },
      raw: { ref_id: "string", method: "string, a CDP method such as Emulation.setGeolocationOverride", params: "object?" },
      read_result: { handle: "uuid", offset: "int?" },
      discard_result: { handle: "uuid" },
      close: { ref_id: "string" },
      stop: { ref_id: "string? to let go of one tab, which stays open" },
    },
    elements: "A line with [ref=e12] is an element; pass ref \"e12\", or a selector (CSS or Playwright's, such as text=Buy), or name it as the page does: role with name, label or test_id, such as \"role\":\"button\",\"name\":\"Save\". Refs last until the page changes; the other ways work again in the next run. Actions wait for the page to settle; settled false means it was still changing after 2 seconds, and opened lists tabs the page opened.",
    headless: {
      use: "A private browser with no window and no logins, for pages that need none, such as a local app. Start with open and a browser name you choose; its ref_id works in every action above. Cookies are kept per name. It closes after 30 minutes without use.",
      open: { browser: "string, e.g. qa", url: "string, file:// works too" },
      tabs: { browser: "string" },
      stop: { browser: "string" },
    },
    changes: {
      since: "open and find return a revision of the whole page. Pass it back as since, {\"action\":\"open\",\"ref_id\":\"...\",\"since\":\"...\"}, to get only the lines removed (-) and added (+) after that read, each group under the line number it is at now. The last 5 revisions of a tab are kept; with an older one you get the whole page.",
      observe: "Add \"observe\": true to click, type, press_key, load_all, hover, select, drag, upload, navigate or dialog to get what changed since the page was last read, in the same answer.",
    },
    batch: {
      use: "The browser_batch tool runs up to 20 of these actions in one tab with one call and stops at the first failure.",
      example: {
        browser: "qa",
        steps: [
          { action: "open", url: "http://localhost:3000" },
          { action: "wait", selector: "h1" },
          { action: "evaluate", expression: "document.title", as: "title" },
          { action: "type", selector: "#search", text: "%{title}" },
          { action: "screenshot" },
        ],
      },
    },
    continuation: "Use next_lineno/next_offset for pagination. response_length: short (60 lines), medium (140), long (300).",
  };
}
