// The MCP server's site readers, run on the server in a worker of their own: the
// extension's code expects a page (document, location) and chrome.storage, so
// this worker registers happy-dom and an in-memory storage, then runs that code
// unchanged. One request at a time, since the document is shared.
import { AsyncLocalStorage } from 'node:async_hooks';
import { Database } from 'bun:sqlite';
import { deserialize, serialize } from 'bun:jsc';
import { GlobalRegistrator } from '@happy-dom/global-registrator';
import * as PropertySymbol from 'happy-dom/lib/PropertySymbol.js';
import { DOMParser as FastDOMParser } from 'linkedom';
import { BROWSER_UA, useWindowParser } from './page';
import type { McpSearch, McpSite } from './types';

// Bun's own fetch and streams: happy-dom's enforce CORS and don't pipe into native streams.
const { fetch: nativeFetch, ReadableStream, WritableStream, TransformStream, Response, Request, Headers, AbortController, AbortSignal, URL, URLSearchParams, Blob, FormData, TextEncoder, TextDecoder } = globalThis;

// The worker's own messaging: happy-dom puts a window's postMessage and message events on the global.
const send = globalThis.postMessage.bind(globalThis);
const listen = globalThis.addEventListener.bind(globalThis);

GlobalRegistrator.register({
  url: 'https://truescore.invalid/',
  settings: { disableJavaScriptEvaluation: true, disableJavaScriptFileLoading: true, disableCSSFileLoading: true, disableIframePageLoading: true, handleDisabledFileLoadingAsSuccess: true },
});

// happy-dom names every element with an id on its window, from any document of that
// window: a DOMParser document's too, which a browser never does. Each parsed page
// whose ids were new to the window (a Letterboxd review's, a poster's) stayed
// reachable from it for the worker's life, ~9 MB a page, so a Similar Picks crawl
// grew it by gigabytes. The names a parse adds come off the window again.
const parseFromString = DOMParser.prototype.parseFromString;

const windowParse = function (this: DOMParser, ...args: Parameters<typeof parseFromString>) {
  // SAFETY: happy-dom keeps each DOMParser's window under this symbol; it is not the global object.
  const window = (this as DOMParser & { [PropertySymbol.window]: object })[PropertySymbol.window];
  const named = new Set(Object.keys(window));
  const parsed = parseFromString.apply(this, args);

  for (const key of Object.keys(window)) if (!named.has(key)) Reflect.deleteProperty(window, key);

  return parsed;
};

// A Letterboxd read parses ~1,000 pages (Similar Picks), half its CPU in happy-dom; linkedom
// parses them ~3× faster. Its documents are only read, never joined to the window's, which
// loadPage alone builds, with happy-dom's parser.
const FAST_PARSED = /(^|\.)letterboxd\.com$/;
const fastParser = new FastDOMParser();

// SAFETY: linkedom's documents implement the DOM the extension's readers query (its types are its own).
const fastParse = fastParser.parseFromString.bind(fastParser) as (...args: Parameters<typeof parseFromString>) => Document;

useWindowParser((html) => windowParse.call(new DOMParser(), html, 'text/html'));

DOMParser.prototype.parseFromString = function (this: DOMParser, ...args: Parameters<typeof parseFromString>) {
  if (FAST_PARSED.test(new URL(pageHref()).hostname)) return fastParse(...args);

  return windowParse.apply(this, args);
};

// Hosts that challenge the server's datacenter IP (Booking's AWS WAF, IKEA's Cloudflare) go through
// the residential proxy the server hands this worker, when it has one.
const PROXY = process.env.TRUESCORE_MCP_PROXY || undefined;
const PROXIED = /(^|\.)(booking|ikea)\.com$/;

// Hosts that refuse a datacenter IP or a script's TLS handshake go first through the home
// relay (packages/web/deploy/home-relay.py), a home machine on the server's tailnet that
// fetches as Chrome. While it's unreachable they fall back to the proxy, or go direct.
const RELAY = process.env.TRUESCORE_HOME_RELAY || undefined;
const RELAY_KEY = process.env.TRUESCORE_HOME_RELAY_KEY ?? '';

// Letterboxd comes back signed in as the relay's user, as the extension reads it.
// Reddit's pages, not its OAuth API, which answers the server's IP.
const RELAYED = /^((www|old)\.)?reddit\.com$|(^|\.)(letterboxd\.com|ltrbxd\.com|booking\.com|ikea\.com|mediamarkt\.(de|at|nl|be|es|it|ch|pl|hu|pt|se|lu)|saturn\.de|decathlon\.mt)$/;

// Decathlon's EU shops wall their pages, but not their review API, which stays direct:
// an item reads up to 15,000 reviews.
const RELAYED_PAGES = /(^|\.)decathlon\.(de|at|ch|fr|be|lu|es|it|nl|pl|pt|co\.uk|ie|cz|sk|hu|ro|se|dk|fi|hr|si|gr|bg|lt|lv|ee)$/;
const relayed = (url: URL) => RELAYED.test(url.hostname) || (RELAYED_PAGES.test(url.hostname) && !url.pathname.startsWith('/api/'));

let relayCheckedAt = 0;
let relayUp = false;

// Whether the relay answers, rechecked a minute after the last look: a sleeping machine
// would otherwise hold every request until its timeout.
const relayAnswers = async () => {
  if (Date.now() - relayCheckedAt > 60_000) {
    relayCheckedAt = Date.now();
    relayUp = await nativeFetch(RELAY ?? '', { signal: AbortSignal.timeout(3000) }).then(
      () => true,
      () => false,
    );
  }

  return relayUp;
};

const relayFetch = async (request: Request, signal: AbortSignal) => {
  const res = await nativeFetch(RELAY ?? '', {
    method: 'POST',
    headers: { 'x-relay-key': RELAY_KEY, 'x-relay-url': request.url, 'x-relay-method': request.method, 'x-relay-headers': JSON.stringify(Object.fromEntries(request.headers)) },
    body: await request.arrayBuffer(),
    signal,
  });

  return new Response(res.body, { status: res.status, headers: { 'content-type': res.headers.get('content-type') ?? '' } });
};

// The page each read is on, for its fetches: a read's background work (Letterboxd's
// Similar Picks crawl) outlives its answer, while the next read moves the document
// elsewhere. loadPage's setURL moves the read's page too (below).
const reading = new AsyncLocalStorage<{ href: string }>();
const pageHref = () => reading.getStore()?.href ?? location.href;

// A content script's fetch: relative URLs resolve against the page, and a
// request's referrer goes out as the Referer and Origin the browser would send.
const pageFetch = async (input: RequestInfo | URL, init: RequestInit = {}) => {
  const url = input instanceof Request ? input.url : new URL(String(input), pageHref()).href;
  const headers = new Headers(init.headers);

  if (!headers.has('user-agent')) headers.set('user-agent', BROWSER_UA);

  // As an English-speaking browser: sites localize by IP otherwise.
  if (!headers.has('accept-language')) headers.set('accept-language', 'en-US,en;q=0.9');
  const referrer = init.referrer || (url.startsWith(new URL(pageHref()).origin) ? pageHref() : '');

  if (referrer && !headers.has('referer')) {
    headers.set('referer', referrer);

    if (!url.startsWith(new URL(referrer).origin)) headers.set('origin', new URL(referrer).origin);
  }

  const host = new URL(url).hostname;
  const signal = init.signal ?? AbortSignal.timeout(30_000);

  if (RELAY && relayed(new URL(url)) && (await relayAnswers())) return relayFetch(new Request(url, { method: init.method, headers, body: init.body }), signal);
  const proxy = PROXY && PROXIED.test(host) ? PROXY : undefined;

  // Bun's fetch takes a proxy (this package's types are the browser's).
  const bunInit: RequestInit & { proxy?: string } = { ...init, headers, referrer: undefined, proxy, signal };

  return nativeFetch(url, bunInit);
};

// chrome.storage in a sqlite file the server names (in memory without one), shared by its
// workers and kept across restarts: the extension's caches keep readings for weeks, so a
// Letterboxd film's crawl is reused by every later read that meets it. The least recently
// written entries go past STORED_MAX.
const STORED_MAX = 20_000;
const store = new Database(process.env.TRUESCORE_MCP_STORE || ':memory:', { create: true });

store.run('PRAGMA busy_timeout = 5000');

store.run('CREATE TABLE IF NOT EXISTS storage (key TEXT PRIMARY KEY, value BLOB NOT NULL, at INTEGER NOT NULL)');

store.run('CREATE INDEX IF NOT EXISTS storage_at ON storage (at)');

const readOne = store.query<{ value: Uint8Array }, [string]>('SELECT value FROM storage WHERE key = ?');
const allKeys = store.query<{ key: string }, []>('SELECT key FROM storage');
const writeOne = store.query<null, [string, Uint8Array, number]>('INSERT OR REPLACE INTO storage (key, value, at) VALUES (?, ?, ?)');
const removeOne = store.query<null, [string]>('DELETE FROM storage WHERE key = ?');
const trim = store.query<null, [number]>('DELETE FROM storage WHERE key IN (SELECT key FROM storage ORDER BY at DESC LIMIT -1 OFFSET ?)');
const keysOf = (keys?: string | string[] | null) => (keys == null ? allKeys.all().map((r) => r.key) : [keys].flat());
let writes = 0;

Object.assign(globalThis, {
  fetch: pageFetch,
  ReadableStream,
  WritableStream,
  TransformStream,
  Response,
  Request,
  Headers,
  AbortController,
  AbortSignal,
  URL,
  URLSearchParams,
  Blob,
  FormData,
  TextEncoder,
  TextDecoder,
  chrome: {
    storage: {
      local: {
        get: async (keys?: string | string[] | null) => Object.fromEntries(keysOf(keys).flatMap((k) => {
          const row = readOne.get(k);

          return row ? [[k, deserialize(row.value)]] : [];
        })),
        set: async (items: Parameters<typeof chrome.storage.local.set>[0]) => {
          for (const [k, v] of Object.entries(items)) writeOne.run(k, serialize(v, { binaryType: 'nodebuffer' }), Date.now());

          if (++writes % 100 === 0) trim.run(STORED_MAX);
        },
        remove: async (keys: string | string[]) => {
          for (const k of [keys].flat()) removeOne.run(k);
        },
        getKeys: async () => keysOf(),
      },
      sync: { get: async () => ({}) },
    },
  },
});

// SAFETY: GlobalRegistrator puts happy-dom's window on the global, with its happyDOM API.
const { happyDOM } = globalThis as typeof globalThis & { happyDOM: { setURL: (url: string) => void } };
const setURL = happyDOM.setURL.bind(happyDOM);

happyDOM.setURL = (url) => {
  setURL(url);
  const page = reading.getStore();

  if (page) page.href = url;
};

// After the globals: cache.ts picks its storage when it's imported.
const { siteFor, SITES } = await import('./sites');
const { localSearch, queryTerms, ratingStats } = await import('../shared/review-search');
const { netScore } = await import('@truescore/gmaps-shared');

type Op = { id: number; op: 'item' | 'list' | 'search' | 'sites' | 'kind'; url?: string; query?: string };

// A search on a site without its own: every review read that holds any of the
// query's OR terms, scored as the extension's search box scores its matches.
const searchRead = async (site: McpSite, url: URL, query: string): Promise<McpSearch> => {
  if (site.search) return site.search(url, query);

  if (!site.item) throw new Error(`TrueScore can't search reviews on ${site.name}`);
  const { reviews } = await site.item(url);
  const matches = localSearch(reviews, (r) => ({ rating: r.rating, title: r.title, body: r.text, meta: r.meta }))(queryTerms(query));
  const { nps, rated } = ratingStats(matches.map((r) => r.rating));
  const five = matches.filter((r) => r.rating === 5).length;
  const one = matches.filter((r) => r.rating === 1).length;

  return { query, matches: matches.length, truescore: rated ? netScore(five - one, rated) : null, positivePct: rated ? Math.round(nps) : null, reviews: matches };
};

let queue = Promise.resolve();

listen('message', ({ data }: MessageEvent<Op>) => {
  // Answered at once: the server asks for it on every request, read or not.
  if (data.op === 'sites') return send({ id: data.id, result: SITES.map((s) => s.name) });

  queue = queue.then(async () => {
    try {
      const asked = new URL(data.url ?? '');
      const found = siteFor(asked);

      if (!found) throw new Error(`TrueScore doesn't read ${asked.host} on the server. Sites it reads: ${SITES.map((s) => s.name).join(', ')}`);
      const { site, url } = found;

      if (data.op === 'kind') return send({ id: data.id, result: site.isList?.(url) || !site.item ? 'list' : 'item' });

      if (data.op === 'search') return send({ id: data.id, result: await reading.run({ href: url.href }, () => searchRead(site, url, data.query ?? '')) });
      const read = data.op === 'list' ? site.list : site.item;

      if (!read) throw new Error(`TrueScore can't read ${data.op === 'list' ? 'listings' : 'single items'} on ${site.name}`);
      send({ id: data.id, result: await reading.run({ href: url.href }, () => read(url)) });
    } catch (e) {
      send({ id: data.id, error: e instanceof Error ? e.message : String(e) });
    }
  });
});

send('ready');
