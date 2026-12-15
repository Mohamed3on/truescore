import { createHash, createHmac, randomUUID, timingSafeEqual } from 'crypto';
import { z } from 'zod';

// OAuth 2.1 for the MCP endpoint, as MCP clients (claude.ai's connectors,
// Claude Code) expect it: protected-resource and authorization-server metadata,
// dynamic client registration, PKCE codes, refresh tokens. Nothing is stored:
// client ids, codes and tokens are HMAC-signed claims. The key is a random secret
// only the server holds (TRUESCORE_OAUTH_SECRET), so a client id, which anyone can
// register for, gives nothing to guess the password against; the password is mixed
// in, so changing it revokes every client at once. Signing in at the consent page
// takes the same password the web app and extension use. Without the secret (local
// dev) the key is random per run.

const PASSWORD = process.env.TRUESCORE_PASSWORD;
const SECRET = createHmac('sha256', process.env.TRUESCORE_OAUTH_SECRET || randomUUID()).update(PASSWORD ?? '').digest();

const ACCESS_S = 3600;
const REFRESH_S = 90 * 86400;
const CODE_S = 120;

const now = () => Math.floor(Date.now() / 1000);

// Redirects go to Claude (claude.ai and claude.com connectors) or to a loopback
// address (Claude Code). Any other host could register itself and send the owner
// a consent link whose code lands on that host.
const CLIENT_HOSTS = new Set(['claude.ai', 'claude.com']);
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

const okRedirect = (uri: string) => {
  try {
    const u = new URL(uri);

    return (u.protocol === 'https:' && CLIENT_HOSTS.has(u.hostname)) || (u.protocol === 'http:' && LOOPBACK.has(u.hostname));
  } catch {
    return false;
  }
};

const REDIRECTS = z.array(z.string().refine(okRedirect)).min(1);

const CLAIMS = {
  client: z.object({ k: z.literal('client'), r: REDIRECTS, n: z.string() }),
  code: z.object({ k: z.literal('code'), c: z.string(), r: z.string(), ch: z.string(), j: z.string(), exp: z.number() }),
  access: z.object({ k: z.literal('access'), c: z.string(), exp: z.number() }),
  refresh: z.object({ k: z.literal('refresh'), c: z.string(), exp: z.number() }),
};

type Kind = keyof typeof CLAIMS;

type Claims<K extends Kind> = z.infer<(typeof CLAIMS)[K]>;

const b64 = (b: Buffer | string) => Buffer.from(b).toString('base64url');
const mac = (body: string) => createHmac('sha256', SECRET).update(body).digest();

const sign = <K extends Kind>(claims: Claims<K>) => {
  const body = b64(JSON.stringify(claims));

  return `${body}.${b64(mac(body))}`;
};

const verify = <K extends Kind>(token: string | null | undefined, kind: K): Claims<K> | null => {
  const [body, sig] = (token ?? '').split('.');

  if (!body || !sig) return null;
  const want = mac(body);
  const got = Buffer.from(sig, 'base64url');

  if (got.length !== want.length || !timingSafeEqual(got, want)) return null;
  const parsed = CLAIMS[kind].safeParse(JSON.parse(Buffer.from(body, 'base64url').toString()));

  if (!parsed.success || ('exp' in parsed.data && parsed.data.exp <= now())) return null;

  // SAFETY: CLAIMS[kind] parsed it, so it is that kind's claims.
  return parsed.data as Claims<K>;
};

// The site's public origin: behind Cloudflare the request reaches us as http://localhost.
export const originOf = (req: Request) => {
  const host = req.headers.get('host') ?? new URL(req.url).host;

  return `${/^(localhost|127\.0\.0\.1)(:|$)/.test(host) ? 'http' : 'https'}://${host}`;
};

const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS' };

const json = (v: Parameters<typeof JSON.stringify>[0], status = 200) =>
  new Response(JSON.stringify(v), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...cors } });

const oauthError = (error: string, description: string, status = 400) => json({ error, error_description: description }, status);

export const preflight = () => new Response(null, { status: 204, headers: { ...cors, 'Access-Control-Max-Age': '86400' } });

export const resourceMetadata = (req: Request) => {
  const origin = originOf(req);

  return json({ resource: `${origin}/mcp`, authorization_servers: [origin], bearer_methods_supported: ['header'], resource_name: 'TrueScore' });
};

export const serverMetadata = (req: Request) => {
  const origin = originOf(req);

  return json({
    issuer: origin,
    authorization_endpoint: `${origin}/oauth/authorize`,
    token_endpoint: `${origin}/oauth/token`,
    registration_endpoint: `${origin}/oauth/register`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
  });
};

const REGISTRATION = z.object({ redirect_uris: REDIRECTS, client_name: z.string().max(100).catch('MCP client').default('MCP client') });

export const register = async (req: Request) => {
  const body = REGISTRATION.safeParse(await req.json().catch(() => null));

  if (!body.success) return oauthError('invalid_redirect_uri', 'redirect_uris must be on claude.ai, claude.com or a loopback address');
  const { redirect_uris, client_name } = body.data;

  return json({
    client_id: sign<'client'>({ k: 'client', r: redirect_uris, n: client_name }),
    client_id_issued_at: now(),
    client_name,
    redirect_uris,
    token_endpoint_auth_method: 'none',
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
  }, 201);
};

// A client's registered redirects, from its signed id.
const redirectsOf = (clientId: string) => verify(clientId, 'client')?.r ?? [];

// Compared as digests, in constant time.
const digest = (s: string) => createHash('sha256').update(s).digest();
const passwordOk = (given: string) => !PASSWORD || timingSafeEqual(digest(given), digest(PASSWORD));

const fieldsOf = async (req: Request) => {
  const form = await req.formData().catch(() => null);

  return (name: string) => form?.get(name)?.toString() ?? '';
};

// The consent page (/oauth/authorize) posts the authorize request's query and the password to /oauth/grant; a
// right password gets the client's redirect, carrying the code.
export const authorize = async (req: Request) => {
  const field = await fieldsOf(req);
  const clientId = field('client_id');
  const redirectUri = field('redirect_uri');
  const challenge = field('code_challenge');

  if (field('response_type') !== 'code') return oauthError('unsupported_response_type', 'Only the code flow is supported');

  if (!redirectsOf(clientId).includes(redirectUri)) return oauthError('invalid_client', 'Unknown client or redirect URI');

  if (field('code_challenge_method') !== 'S256' || !challenge) return oauthError('invalid_request', 'PKCE with S256 is required');

  if (!passwordOk(field('password'))) return oauthError('access_denied', 'Wrong password', 401);
  const redirect = new URL(redirectUri);
  redirect.searchParams.set('code', sign<'code'>({ k: 'code', c: clientId, r: redirectUri, ch: challenge, j: randomUUID(), exp: now() + CODE_S }));

  if (field('state')) redirect.searchParams.set('state', field('state'));

  return json({ redirect: redirect.href });
};

// Codes are single-use: a redeemed one is remembered until it would expire anyway.
const redeemed = new Map<string, number>();

const tokens = (clientId: string) => ({
  access_token: sign<'access'>({ k: 'access', c: clientId, exp: now() + ACCESS_S }),
  refresh_token: sign<'refresh'>({ k: 'refresh', c: clientId, exp: now() + REFRESH_S }),
  token_type: 'Bearer',
  expires_in: ACCESS_S,
});

export const token = async (req: Request) => {
  const field = await fieldsOf(req);
  const clientId = field('client_id');

  if (field('grant_type') === 'refresh_token') {
    const refresh = verify(field('refresh_token'), 'refresh');

    if (!refresh || (clientId && refresh.c !== clientId)) return oauthError('invalid_grant', 'Refresh token is invalid or expired');

    return json(tokens(refresh.c));
  }

  if (field('grant_type') !== 'authorization_code') return oauthError('unsupported_grant_type', 'Use authorization_code or refresh_token');
  const code = verify(field('code'), 'code');

  if (!code || code.c !== clientId || code.r !== field('redirect_uri') || redeemed.has(code.j)) return oauthError('invalid_grant', 'Code is invalid, expired or used');

  if (b64(createHash('sha256').update(field('code_verifier')).digest()) !== code.ch) return oauthError('invalid_grant', 'PKCE verification failed');

  for (const [j, exp] of redeemed) if (exp < now()) redeemed.delete(j);

  redeemed.set(code.j, code.exp);

  return json(tokens(clientId));
};

// A bearer token from this server, or the password header the extension sends.
export const mcpAuthed = (req: Request) => {
  if (!PASSWORD || req.headers.get('x-truescore-key') === PASSWORD) return true;
  const bearer = req.headers.get('authorization')?.match(/^Bearer (.+)$/i)?.[1];

  return !!verify(bearer, 'access');
};

export const unauthorized = (req: Request) => new Response(JSON.stringify({ error: 'invalid_token' }), {
  status: 401,
  headers: {
    'Content-Type': 'application/json',
    'WWW-Authenticate': `Bearer resource_metadata="${originOf(req)}/.well-known/oauth-protected-resource"`,
    ...cors,
  },
});
