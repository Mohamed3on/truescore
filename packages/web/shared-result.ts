import { signedNet } from '@truescore/gmaps-shared';
import type { McpList } from '../extension/src/mcp/types';
import type { SharedLookupEvent } from './shared-lookup';
import { counted, numberLabel as number, resultNode as node } from './shared-dom';
import { mountTally } from './shared-tally';
import { mountSiteItem } from './shared-item';

function showHeading(root: HTMLElement, title: string, url: string, source: string) {
  const heading = node('h1', title);
  heading.id = 'sharedTitle';
  const intro = node('div', '', 'shared-heading');
  intro.append(heading);
  root.replaceChildren(intro);
  const parsed = URL.parse(url);

  if (parsed && ['https:', 'http:'].includes(parsed.protocol)) {
    const link = node('a', source);
    link.href = parsed.href;
    intro.append(link);
  }

  document.title = `${title} · TrueScore`;
}

function showListing(root: HTMLElement, reading: McpList) {
  const reddit = reading.site === 'Reddit';
  showHeading(root, reddit ? 'Reddit threads' : `${reading.site} results`, reading.url, `View on ${reading.site}`);

  const note = reddit ? 'Posts in Reddit’s order.' : reading.note;

  if (note) root.append(node('p', note));

  if (!reading.items.length) {
    root.append(node('p', 'No results on this page.'));

    return;
  }

  const list = node('ol', '', 'shared-listing');

  for (const item of reading.items) {
    const entry = node('li');
    const link = node('a', item.name);
    link.href = `?${new URLSearchParams({ url: item.url })}`;
    const count = counted(item.reviewCount, reddit ? 'comment' : 'review');
    const score = item.truescore == null ? '' : `TrueScore ${number(item.truescore)}`;
    const net = item.positivePct == null ? '' : `${signedNet(item.positivePct)}% net positive`;
    const summary = [score, net, count].filter(Boolean).join(' · ');
    const meta = node('p', summary);
    meta.className = 'shared-meta';
    entry.append(link, meta);
    list.append(entry);
  }

  root.append(list);
}

export function drawSharedResult(root: HTMLElement, url: string, signal: AbortSignal) {
  let tally: ReturnType<typeof mountTally> | undefined;

  return (event: SharedLookupEvent) => {
    switch (event.type) {
      case 'item':
        showHeading(root, event.item.name || `${event.item.site} item`, event.item.url, `View on ${event.item.site}`);
        mountSiteItem(root, event, url, signal);
        break;
      case 'list':
        showListing(root, event.list);
        break;
      case 'thread':
        showHeading(root, event.thread.title || 'Reddit thread', event.url, 'View on Reddit');
        tally = mountTally(root, event.thread, event.url, signal);
        break;
      case 'tally':
        tally?.(event.event);
        break;
    }
  };
}
