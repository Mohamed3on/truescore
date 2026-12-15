import type { McpSite } from './types';
import { AMAZON_SITES } from './sites/amazon';
import { BAZAARVOICE_SITES } from './sites/bazaarvoice';
import { DECATHLON_SITES } from './sites/decathlon';
import { MEDIA_SITES } from './sites/media';
import { REDDIT_SITES } from './sites/reddit';
import { RETAIL_SITES } from './sites/retail';
import { STAMPED_SITES } from './sites/stamped';
import { TRAVEL_SITES } from './sites/travel';

export const SITES: McpSite[] = [...STAMPED_SITES, ...BAZAARVOICE_SITES, ...DECATHLON_SITES, ...RETAIL_SITES, ...TRAVEL_SITES, ...MEDIA_SITES, ...AMAZON_SITES, ...REDDIT_SITES];

// The site that reads a URL, and the URL as it reads it: a pasted link with or
// without the www. its site expects is read as the one with.
export const siteFor = (url: URL) => {
  const other = new URL(url);
  other.hostname = url.hostname.startsWith('www.') ? url.hostname.slice(4) : `www.${url.hostname}`;

  for (const u of [url, other]) {
    const site = SITES.find((s) => s.matches(u));

    if (site) return { site, url: u };
  }

  return null;
};
