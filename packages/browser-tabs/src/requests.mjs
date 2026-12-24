import { isUtf8 } from 'node:buffer';

const ENTRIES = 500;
const KEPT_BODY = 1 << 20;
const KEPT_TOTAL = 10 << 20;
const KEPT_TYPES = new Set(['document', 'xhr', 'fetch']);
const SECRET = /^(cookie|set-cookie|authorization|proxy-authorization)$|token|secret|api-?key|password|session|csrf|xsrf/i;

export const MAX_BODY = 10 << 20;

export function headerLines(headers, secrets) {
  return headers.map(({ name, value }) => `${name}: ${!secrets && SECRET.test(name) ? `(hidden, ${value.length} characters)` : value}`);
}

/** The latest requests of one page, with the small text bodies Chrome would drop on the next navigation. */
export class Requests {
  constructor(page) {
    this.entries = [];
    this.dropped = 0;
    this.count = 0;
    this.known = new WeakMap();
    page.on('request', request => this.add(request));
    page.on('response', response => {
      const entry = this.add(response.request());
      entry.response = response;
      entry.status = response.status();
    });
    page.on('requestfailed', request => {
      this.add(request).failed = request.failure()?.errorText || 'failed';
    });
    page.on('requestfinished', request => {
      const entry = this.add(request);
      entry.finishing = this.finish(entry).catch(() => {}).finally(() => { entry.done = true; });
    });
    page.requests().then(earlier => earlier.forEach(request => this.catchUp(request))).catch(() => {});
  }

  add(request) {
    const known = this.known.get(request);
    if (known) return known;
    const entry = { id: `r${++this.count}`, request, method: request.method(), url: request.url(), type: request.resourceType() };
    this.known.set(request, entry);
    this.entries.push(entry);
    if (this.entries.length > ENTRIES) {
      this.entries.shift();
      this.dropped++;
    }
    return entry;
  }

  catchUp(request) {
    if (this.known.has(request)) return;
    const entry = this.add(request);
    const response = request.existingResponse();
    if (response) {
      entry.response = response;
      entry.status = response.status();
    }
    if (request.failure()) entry.failed = request.failure().errorText || 'failed';
    else if (response && request.timing().responseEnd >= 0) entry.finishing = this.finish(entry).catch(() => {}).finally(() => { entry.done = true; });
  }

  async finish(entry) {
    entry.ms = Math.max(0, Math.round(entry.request.timing().responseEnd));
    entry.bytes = (await entry.request.sizes()).responseBodySize;
    if (!KEPT_TYPES.has(entry.type) || entry.bytes > KEPT_BODY || !entry.response || (entry.status >= 300 && entry.status < 400)) return;
    const body = await entry.response.body();
    if (body.length > KEPT_BODY || (body.length === 0 && entry.bytes > 0)) return;
    entry.body = body;
    let total = 0;
    for (const kept of this.entries.toReversed()) {
      total += kept.body?.length ?? 0;
      if (total > KEPT_TOTAL) kept.body = undefined;
    }
  }

  find(id) {
    return this.entries.find(entry => entry.id === id);
  }

  clear() {
    this.entries = [];
    this.dropped = 0;
  }
}

export function requestLine({ id, status, failed, method, type, ms, bytes, url }) {
  const outcome = failed ? `failed (${failed})` : status ?? 'pending';
  return `${id}  ${outcome}  ${method}  ${type}  ${ms ?? '-'}ms  ${bytes ?? '-'}B  ${url}`;
}

const EXTENSIONS = { 'application/json': 'json', 'text/html': 'html', 'text/csv': 'csv', 'application/pdf': 'pdf', 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif', 'image/svg+xml': 'svg', 'application/zip': 'zip' };

/** The text of a body, or null when it is binary, with the extension a file of it should have. */
export function readBody(body, contentType = '') {
  const kind = contentType.split(';')[0].trim().toLowerCase();
  const charset = /charset="?([^";\s]+)/i.exec(contentType)?.[1];
  const known = EXTENSIONS[kind];
  if (charset && !/^utf-?8$/i.test(charset)) {
    try {
      return { text: new TextDecoder(charset).decode(body), extension: known ?? 'txt' };
    } catch {}
  }
  if (isUtf8(body) && !body.includes(0)) return { text: body.toString('utf8'), extension: known ?? 'txt' };
  return { text: null, extension: known ?? 'bin' };
}
