// The worker's one document, loaded with a URL's HTML so the extension's
// DOM-reading code (getProductInfo, a grid's card selectors) reads it as it
// reads the live page. Scripts never run: only the server's HTML is there.

export const BROWSER_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36';

interface HappyDomApi { setURL: (url: string) => void }

// The window's own parser, which the document's nodes need: the worker hands it here when
// it gives DOMParser a faster one whose documents never join the window's.
let parseForWindow = (html: string) => new DOMParser().parseFromString(html, 'text/html');

export const useWindowParser = (parse: typeof parseForWindow) => {
  parseForWindow = parse;
};

export const loadPage = async (url: string) => {
  const res = await fetch(url, { headers: { accept: 'text/html', 'accept-language': 'en-US,en;q=0.9' } });

  if (!res.ok) throw new Error(`${new URL(url).host} answered ${res.status} for its page`);
  // Without its stylesheets and frames, which nothing reads: happy-dom's parser
  // drops the rest of a page after a <style scoped>, and logs every frame it won't load.
  const html = (await res.text()).replace(/<(style|iframe)\b[^>]*>[\s\S]*?<\/\1>/gi, '');
  const parsed = parseForWindow(html);

  // SAFETY: the worker registers happy-dom's window on the global, which carries its happyDOM API.
  (globalThis as typeof globalThis & { happyDOM: HappyDomApi }).happyDOM.setURL(res.url || url);
  const root = document.documentElement;

  // A copy: removing attributes changes the live list.
  for (const { name } of Array.from(root.attributes)) root.removeAttribute(name);

  for (const { name, value } of parsed.documentElement.attributes) root.setAttribute(name, value);
  root.replaceChildren(document.importNode(parsed.head, true), document.importNode(parsed.body, true));

  return document;
};

// Every page of a listing, following ?page=N until one adds no new cards.
export const loadPages = async <T>(url: URL, read: (doc: Document) => T[], keyOf: (t: T) => string, maxPages = 20) => {
  const seen = new Map<string, T>();

  for (let page = 1; page <= maxPages; page++) {
    const next = new URL(url);

    if (page > 1) next.searchParams.set('page', String(page));
    const before = seen.size;

    for (const t of read(await loadPage(next.href))) if (!seen.has(keyOf(t))) seen.set(keyOf(t), t);

    if (seen.size === before) break;
  }

  return [...seen.values()];
};
