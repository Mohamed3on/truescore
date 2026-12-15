import type { McpSite } from './types';
import { BAZAARVOICE_SITES } from './sites/bazaarvoice';
import { DECATHLON_SITES } from './sites/decathlon';
import { MEDIA_SITES } from './sites/media';
import { RETAIL_SITES } from './sites/retail';
import { STAMPED_SITES } from './sites/stamped';
import { TRAVEL_SITES } from './sites/travel';

export const SITES: McpSite[] = [...STAMPED_SITES, ...BAZAARVOICE_SITES, ...DECATHLON_SITES, ...RETAIL_SITES, ...TRAVEL_SITES, ...MEDIA_SITES];

export const siteFor = (url: URL) => SITES.find((s) => s.matches(url));
