import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { Database } from 'bun:sqlite';
import { z } from 'zod';
import { PROXY_URL } from '../browser';
import { DB_PATH } from '../db';
import { isMapsUrl, mapsItem, mapsSearch, mapsTopics } from './maps';
import { mcpAuthed, unauthorized } from './oauth';
import type { McpItem, McpList, McpLookup, McpSearch } from '../../extension/src/mcp/types';

// The owner's Goodreads library as the extension last sent it (/api/goodreads/library), for the worker's picks.
export const GOODREADS_LIBRARY = DB_PATH.replace(/\.sqlite$/, '') + '-goodreads-library.json';

// TrueScore as an MCP server (Streamable HTTP, stateless): Claude hands it a
// URL and gets what the extension shows there. Google Maps runs through the
// server's own routes (maps.ts); every other site runs the extension's own code
// in a worker (packages/extension/src/mcp), which needs a page and chrome.storage.

// What the worker answers each op with.
type Answers = { item: McpItem; list: McpList; search: McpSearch; sites: string[]; kind: McpLookup['type'] };

type Op = keyof Answers;

type Answer = Answers[Op];

type Reply = { id: number; result?: Answer; error?: string };

interface SitesWorker {
  post: <O extends Op>(op: O, url?: string, query?: string) => Promise<Answers[O]>;
  // Calls sent and not yet answered.
  busy: () => number;
}

// Each worker reads one site at a time (its document is shared), so a second one keeps
// a long read (a Letterboxd crawl) from holding every other read behind it.
const WORKERS = 2;
const workers: SitesWorker[] = [];
const STORE_PATH = DB_PATH.replace(/\.sqlite$/, '') + '-mcp.sqlite';
let storeReady = false;

// The most memory this process may reach while the worker reads a site. A read that
// passes it (a crawl holding hundreds of pages) ends the worker and fails, rather than
// swapping the whole box to a standstill.
const MEMORY_CAP = 2.5e9;

const spawn = (): SitesWorker => {
  // Set WAL once before the workers open their shared database. Two workers
  // switching a fresh file to WAL at the same time can fail with SQLITE_BUSY.
  if (!storeReady) {
    using store = new Database(STORE_PATH, { create: true });
    store.run('PRAGMA journal_mode = WAL');
    storeReady = true;
  }

  // The residential proxy, for the hosts that challenge this server's IP (see the worker),
  // and the file the workers keep the extension's storage in.
  const env = { ...process.env, TRUESCORE_MCP_PROXY: PROXY_URL ?? '', TRUESCORE_MCP_STORE: STORE_PATH, TRUESCORE_GR_LIBRARY: GOODREADS_LIBRARY };
  const w = new Worker(new URL('../../extension/src/mcp/worker.ts', import.meta.url).href, { env });
  const pending = new Map<number, { resolve: (v: Answer) => void; reject: (e: Error) => void }>();
  let next = 0;

  // Ends the worker and fails every call on it: the next call starts a fresh one.
  const end = (reason: string) => {
    w.terminate();

    if (workers.includes(self)) workers.splice(workers.indexOf(self), 1);
    clearInterval(watch);

    for (const call of pending.values()) call.reject(new Error(reason));
    pending.clear();
  };

  const watch = setInterval(() => {
    if (pending.size && process.memoryUsage.rss() > MEMORY_CAP) {
      console.error('[mcp-worker] over the memory cap, restarting it');
      end('That read needed more memory than the server allows');
    }
  }, 1000);

  const ready = new Promise<void>((resolve, reject) => {
    w.onmessage = ({ data }: MessageEvent<'ready' | Reply>) => {
      if (data === 'ready') return resolve();
      const call = pending.get(data.id);
      pending.delete(data.id);

      if (data.result === undefined) call?.reject(new Error(data.error ?? 'The site reader gave no answer'));
      else call?.resolve(data.result);
    };

    w.onerror = (e) => {
      console.error('[mcp-worker]', e.message);
      reject(new Error(e.message));
      end('The site reader crashed — try again');
    };
  });

  const self: SitesWorker = {
    busy: () => pending.size,
    post: <O extends Op>(op: O, url?: string, query?: string) => {
      const id = ++next;

      return new Promise<Answers[O]>((resolve, reject) => {
        // SAFETY: the worker answers call `id` with `op`'s answer (Answers).
        pending.set(id, { resolve: (v) => resolve(v as Answers[O]), reject });
        // A worker that fails to start ends, failing this call with it.
        ready.then(() => w.postMessage({ id, op, url, query }), () => {});
        // A read past this would still hold the worker (it runs one at a time), so it ends too.
        setTimeout(() => pending.has(id) && end('The site took too long to answer'), 150_000);
      });
    },
  };

  return self;
};

// An idle worker, a new one while there's room, or else the least busy.
const sitesWorker = () => {
  const idle = workers.find((w) => !w.busy());

  if (idle) return idle;

  if (workers.length < WORKERS) {
    workers.push(spawn());

    return workers.at(-1)!;
  }

  return workers.reduce((a, b) => (b.busy() < a.busy() ? b : a));
};

// A reading is kept a few minutes, so paging through its reviews doesn't refetch them.
const KEEP_MS = 10 * 60 * 1000;

type MapsItem = Awaited<ReturnType<typeof mapsItem>>;

type MapsSearch = Awaited<ReturnType<typeof mapsSearch>>;

type MapsTopics = Awaited<ReturnType<typeof mapsTopics>>;

type Reading = McpItem | McpList | McpSearch | MapsItem | MapsSearch | MapsTopics;

const kept = new Map<string, { ts: number; value: Promise<Reading> }>();

// Keys start with the tool's name, so a key's reading is always that tool's kind.
const keep = <R extends Reading>(key: string, read: () => Promise<R>): Promise<R> => {
  for (const [k, v] of kept) if (Date.now() - v.ts > KEEP_MS) kept.delete(k);
  const hit = kept.get(key);

  if (hit) {
    // SAFETY: a key is only ever kept with the reading its tool makes (see above).
    return hit.value as Promise<R>;
  }

  const value = read();
  kept.set(key, { ts: Date.now(), value });
  value.catch(() => kept.delete(key));

  return value;
};

export const readSiteItem = async (url: URL): Promise<McpItem> => {
  const key = `item ${url.href}`;
  const item = await keep(key, () => sitesWorker().post('item', url.href));

  if (item.pending) kept.delete(key);

  return item;
};

const readSiteList = (url: URL) => keep(`list ${url.href}`, () => sitesWorker().post('list', url.href));

export const readSiteSearch = (url: URL, query: string) =>
  keep(`search ${url.href} ${query.toLowerCase()}`, () => sitesWorker().post('search', url.href, query));

export const readSiteLink = async (url: URL): Promise<McpLookup> => {
  const type = await sitesWorker().post('kind', url.href);

  return type === 'list' ? { type, list: await readSiteList(url) } : { type, item: await readSiteItem(url) };
};

const parseUrl = (url: string) => {
  try {
    return new URL(url.trim());
  } catch {
    throw new Error(`Not a URL: ${url}`);
  }
};

// One page of a reading's reviews, with what's needed to ask for the next.
const page = <R, T extends { reviews: R[] }>({ reviews, ...rest }: T, offset: number, limit: number) => {
  const shown = reviews.slice(offset, offset + limit);
  const more = offset + shown.length < reviews.length;

  return { ...rest, reviewsTotal: reviews.length, reviewsOffset: offset, nextReviewsOffset: more ? offset + shown.length : null, reviews: shown };
};

// A tool's handler: its JSON answer, or its error's message as a tool error.
const tool = <A>(run: (args: A) => Promise<string>) => async (args: A) => {
  try {
    return { content: [{ type: 'text' as const, text: await run(args) }] };
  } catch (e) {
    return { isError: true, content: [{ type: 'text' as const, text: e instanceof Error ? e.message : String(e) }] };
  }
};

const URL_ARG = z.string().describe('The page URL, as copied from the browser');
const OFFSET_ARG = z.number().int().min(0).default(0).describe('First review to return (from a previous nextReviewsOffset)');
const LIMIT_ARG = z.number().int().min(1).max(500).default(150).describe('How many reviews to return');

const INSTRUCTIONS = `TrueScore replaces inflated star averages with scores from what reviewers actually decided: the net share of 5★ over 1★ reviews ("positivePct", -100..100) and the TrueScore, which weights that share by how many reviewed ("truescore" = net·|net|/total; on Google Maps the TrueScore is the percentage, counted over trusted reviewers only).
Use truescore_item for one product/place/book/hotel page, truescore_list for a listing, search or category page (it ranks every item on it), truescore_search_reviews to find what reviewers say about a topic, and truescore_maps_topics for a Google Maps place's topics. Reviews come in pages: pass nextReviewsOffset back to read more. Read the reviews yourself to summarize or answer questions about an item.`;

let note: Promise<string> | undefined;

// The sites, asked of a worker once.
const sitesNote = () => note ??= sitesWorker().post('sites').then(
  (names) => `Sites: Google Maps, ${names.join(', ')}.`,
  () => {
    note = undefined;

    return 'Sites: Google Maps.';
  },
);

const build = (sites: string) => {
  const server = new McpServer({ name: 'truescore', version: '1.0.0' }, { instructions: `${INSTRUCTIONS}\n${sites}` });

  server.registerTool('truescore_item', {
    title: 'TrueScore of an item',
    description: `The TrueScore, net-positive share, star histogram, extras the extension shows (sub-ratings, value for money, removed reviews…) and the reviews of one item page. ${sites}`,
    inputSchema: { url: URL_ARG, reviews_offset: OFFSET_ARG, reviews_limit: LIMIT_ARG },
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, tool(async ({ url, reviews_offset, reviews_limit }) => {
    const u = parseUrl(url);
    const reading = isMapsUrl(u) ? await keep(`item ${u.href}`, () => mapsItem(u.href)) : await readSiteItem(u);

    return JSON.stringify(page(reading, reviews_offset, reviews_limit));
  }));

  server.registerTool('truescore_list', {
    title: 'Rank a listing by TrueScore',
    description: `Every item on a listing, search-results or category page (all its pages), each with its TrueScore, net-positive share and review count, best first. Google Maps has no listings here: read its places one at a time with truescore_item. ${sites}`,
    inputSchema: { url: URL_ARG },
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, tool(async ({ url }) => {
    const u = parseUrl(url);

    if (isMapsUrl(u)) throw new Error('For Google Maps, look places up one at a time with truescore_item');

    return JSON.stringify(await readSiteList(u));
  }));

  server.registerTool('truescore_search_reviews', {
    title: 'Search an item\'s reviews',
    description: 'Every review of an item that mentions the query (any of its terms; join alternatives with " OR ", e.g. "noise OR loud"), with the TrueScore of just those reviews. Uses the site\'s own search where the extension does, so it reaches past the reviews truescore_item returns.',
    inputSchema: { url: URL_ARG, query: z.string().min(1).describe('Words to find; " OR " separates alternatives'), reviews_offset: OFFSET_ARG, reviews_limit: LIMIT_ARG },
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, tool(async ({ url, query, reviews_offset, reviews_limit }) => {
    const u = parseUrl(url);
    const reading = isMapsUrl(u) ? await keep<MapsSearch>(`search ${u.href} ${query.toLowerCase()}`, () => mapsSearch(u.href, query)) : await readSiteSearch(u, query);

    return JSON.stringify(page(reading, reviews_offset, reviews_limit));
  }));

  server.registerTool('truescore_maps_topics', {
    title: 'Topics of a Google Maps place',
    description: 'A Google Maps place\'s topics (Google\'s review chips: dishes, service, noise…), each re-scored over the trusted reviews that mention it, with how many praise or complain about it.',
    inputSchema: { url: URL_ARG },
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, tool(async ({ url }) => {
    const u = parseUrl(url);

    if (!isMapsUrl(u)) throw new Error('Topics are for Google Maps places');

    return JSON.stringify(await keep(`topics ${u.href}`, () => mapsTopics(u.href)));
  }));

  return server;
};

export async function handleMcp(req: Request) {
  if (!mcpAuthed(req)) return unauthorized(req);
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  await build(await sitesNote()).connect(transport);

  return transport.handleRequest(req);
}
