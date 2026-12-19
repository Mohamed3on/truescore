import * as z from 'zod/mini';

const REDDIT_HOSTS = new Set(['reddit.com', 'www.reddit.com', 'old.reddit.com', 'new.reddit.com', 'np.reddit.com', 'm.reddit.com', 'redd.it']);
const THREAD_PATH = /^\/(?:r\/[^/]+\/)?comments\/[a-z\d]+(?:\/|$)/i;
const SHARE_PATH = /^\/r\/[^/]+\/s\/[a-z\d]+\/?$/i;

const SHORT_PATH = /^\/([a-z\d]+)\/?$/i;

export const isRedditThreadLink = (url: URL) => REDDIT_HOSTS.has(url.hostname) &&
  (url.hostname === 'redd.it' ? SHORT_PATH.test(url.pathname) : THREAD_PATH.test(url.pathname) || SHARE_PATH.test(url.pathname));

// App shares use /s/ links. Follow only Reddit's own redirects and stop at the
// post URL, before fetching its page. Comment links also resolve to the post.
export async function resolveRedditThread(input: URL, request: (url: URL, init: RequestInit) => Promise<Response> = fetch): Promise<URL> {
  let url = new URL(input);

  for (let hop = 0; hop < 4; hop++) {
    if (!isRedditThreadLink(url) || !['https:', 'http:'].includes(url.protocol) || url.port || url.username || url.password) break;

    const shortId = url.hostname === 'redd.it' && SHORT_PATH.exec(url.pathname)?.[1];
    const post = shortId ? `/comments/${shortId}/` : THREAD_PATH.exec(url.pathname)?.[0];

    if (post) {
      const thread = new URL(post.endsWith('/') ? post : `${post}/`, 'https://www.reddit.com');
      const sort = url.searchParams.get('sort');

      if (sort) thread.searchParams.set('sort', sort);

      return thread;
    }

    const share = new URL(url.pathname, 'https://www.reddit.com');
    const response = await request(share, { redirect: 'manual', signal: AbortSignal.timeout(8_000) });
    const next = response.headers.get('location');
    await response.body?.cancel();

    if (response.status < 300 || response.status >= 400 || !next) break;
    url = new URL(next, share);
  }

  throw new Error('Share a Reddit thread link to run a Tally');
}

const AGENT = process.env.REDDIT_USER_AGENT || 'TrueScore/1.0';
let token: { value: string; until: number } | null = null;

const TOKEN = z.object({ access_token: z.string(), expires_in: z.number() });

const bearer = async () => {
  if (token && Date.now() < token.until) return token.value;
  const { REDDIT_CLIENT_ID: id, REDDIT_CLIENT_SECRET: secret } = process.env;

  if (!id || !secret) throw new Error('Reddit needs REDDIT_CLIENT_ID and REDDIT_CLIENT_SECRET on the server');

  const res = await fetch('https://www.reddit.com/api/v1/access_token', {
    method: 'POST',
    headers: { authorization: `Basic ${btoa(`${id}:${secret}`)}`, 'user-agent': AGENT, 'content-type': 'application/x-www-form-urlencoded' },
    body: 'grant_type=client_credentials',
    signal: AbortSignal.timeout(30_000),
  });

  if (!res.ok) throw new Error(`Reddit's token endpoint answered ${res.status}`);
  const t = TOKEN.parse(await res.json());
  // Renewed a minute early, so a token never lapses mid-read.
  token = { value: t.access_token, until: Date.now() + (t.expires_in - 60) * 1000 };

  return token.value;
};

// The page's listing from the API: its path and query, as the page's `.json` has them.
export const fetchRedditListing = async (url: URL) => {
  if (/^\/r\/[^/]+\/s\//.test(url.pathname)) throw new Error('That\'s a Reddit share link: open it and pass the thread\'s own URL (/r/…/comments/…)');
  // Set as a path, never resolved against the host: a "//host/…" path would carry the token off Reddit.
  const u = new URL('https://oauth.reddit.com');
  u.pathname = url.pathname.replace(/\/(\.json)?$/, '');
  u.search = url.search;
  u.searchParams.set('raw_json', '1');
  const res = await fetch(u, { headers: { authorization: `Bearer ${await bearer()}`, 'user-agent': AGENT }, redirect: 'error', signal: AbortSignal.timeout(30_000) });

  if (!res.ok) throw new Error(`Reddit answered ${res.status}`);

  return res.json();
};
