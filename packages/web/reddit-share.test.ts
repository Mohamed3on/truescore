import { expect, test } from 'bun:test';
import { resolveRedditThread } from '../extension/src/mcp/sites/reddit-thread';

test('resolves an iOS share link to the whole Reddit post', async () => {
  const redirect: typeof fetch = Object.assign(async () => new Response(null, {
    status: 301,
    headers: { location: '/r/Cooking/comments/abc123/a_recipe/def456/?share_id=tracking&sort=top' },
  }), { preconnect: fetch.preconnect });

  const url = await resolveRedditThread(new URL('https://www.reddit.com/r/Cooking/s/shareId'), redirect);
  expect(url.href).toBe('https://www.reddit.com/r/Cooking/comments/abc123/?sort=top');
});

test('accepts a legacy short link without fetching its destination', async () => {
  const url = await resolveRedditThread(new URL('https://redd.it/abc123'));
  expect(url.href).toBe('https://www.reddit.com/comments/abc123/');
});

test('stops if a Reddit share redirects away from Reddit', async () => {
  const redirect: typeof fetch = Object.assign(async () => new Response(null, {
    status: 302,
    headers: { location: 'https://example.com/r/Cooking/comments/abc123/' },
  }), { preconnect: fetch.preconnect });

  await expect(resolveRedditThread(new URL('https://www.reddit.com/r/Cooking/s/shareId'), redirect)).rejects.toThrow('Reddit thread link');
});
