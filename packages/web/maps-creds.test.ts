import { test, expect, describe, afterEach } from 'bun:test';

// maps-creds resolves the env session lazily, but caches it once adopted — so
// each case needs a fresh module instance.
const freshModule = async () => {
  const url = `./maps-creds?${Math.random()}`;

  // SAFETY: the query only makes a fresh instance of ./maps-creds.
  return import(url) as Promise<typeof import('./maps-creds')>;
};

const ENV_KEYS = ['TRUESCORE_MAPS_BGKEY', 'TRUESCORE_MAPS_BGBIND', 'TRUESCORE_MAPS_SESSION', 'TRUESCORE_MAPS_AT', 'TRUESCORE_MAPS_COOKIES'] as const;

const setEnv = (vals: Partial<Record<(typeof ENV_KEYS)[number], string>>) => {
  for (const k of ENV_KEYS) delete process.env[k];
  Object.assign(process.env, vals);
};

afterEach(() => setEnv({}));

const FULL = {
  TRUESCORE_MAPS_BGKEY: 'bg', TRUESCORE_MAPS_BGBIND: 'bb',
  TRUESCORE_MAPS_SESSION: 'sid', TRUESCORE_MAPS_AT: 'at',
  TRUESCORE_MAPS_COOKIES: 'SID=x; HSID=y',
};

describe('the env session is all of it or none of it', () => {
  test('a complete env session is adopted as one value', async () => {
    setEnv(FULL);
    const { mapsSession, getMapsCreds } = await freshModule();
    expect(mapsSession()).toEqual({ creds: { bgkey: 'bg', bgbind: 'bb', sessionId: 'sid', at: 'at', hl: 'en' }, cookies: 'SID=x; HSID=y' });
    expect(getMapsCreds()?.bgkey).toBe('bg');
  });

  test('a bgkey with no cookies is refused, not half-adopted', async () => {
    // This was the bug: creds came back with no matching cookie override, so
    // googleFetch paired an env bgkey with the anonymous baked jar — every
    // review RPC empty, read as a stale session, a doomed mint every 60s.
    const { TRUESCORE_MAPS_COOKIES: _drop, ...noCookies } = FULL;
    setEnv(noCookies);
    const { mapsSession, getMapsCreds } = await freshModule();
    expect(mapsSession()).toBeNull();
    expect(getMapsCreds()).toBeNull();
  });

  test('bgbind may be blank — Google stopped sending it on the review RPC', async () => {
    const { TRUESCORE_MAPS_BGBIND: _drop, ...noBind } = FULL;
    setEnv(noBind);
    const { getMapsCreds } = await freshModule();
    expect(getMapsCreds()).toEqual({ bgkey: 'bg', bgbind: '', sessionId: 'sid', at: 'at', hl: 'en' });
  });

  test('a partial creds set is refused too', async () => {
    setEnv({ TRUESCORE_MAPS_BGKEY: 'bg', TRUESCORE_MAPS_COOKIES: 'SID=x' });
    const { mapsSession } = await freshModule();
    expect(mapsSession()).toBeNull();
  });

  test('a throttled scrape shows the banner until the next good reply', async () => {
    setEnv(FULL);
    const { mapsSessionHealthy, onThrottledScrape, onFreshRpc } = await freshModule();
    expect(mapsSessionHealthy()).toBe(true);
    onThrottledScrape();
    expect(mapsSessionHealthy()).toBe(false);
    onFreshRpc();
    expect(mapsSessionHealthy()).toBe(true);
  });

  test('unconfigured is null, not a throw — a credless deploy still serves', async () => {
    setEnv({});
    const { mapsSession, mapsSessionHealthy } = await freshModule();
    expect(mapsSession()).toBeNull();
    expect(mapsSessionHealthy()).toBe(false);
  });
});

describe('the proactive mint runs every interval', () => {
  const H = 3_600_000;

  test('a session seeded seconds after the timer started is renewed on the next tick', async () => {
    // Prod: timer started 00:47:09, boot mint seeded 00:47:15, so the 04:47:09
    // tick saw 239.9 min < 240 and skipped: the mint ran every 8 h.
    const { timerMintDue } = await freshModule();
    expect(timerMintDue(6_000, 4 * H, 4 * H)).toBe(true);
  });

  test('a reactive mint in the last half interval skips the tick', async () => {
    const { timerMintDue } = await freshModule();
    expect(timerMintDue(3 * H, 4 * H, 4 * H)).toBe(false);
  });
});
