import {
  classifyLink,
  parseMarkdown,
  renderMarkdownHtml,
  type LinkPolicyOptions,
  type PublicEcosystemProduct,
  type PublicIncidentDetail,
  type PublicIncidentsIndex,
  type PublicSummary,
} from '@bike4mind/common/status';

export const FEED_MAX_ENTRIES = 50;
/** The most recently updated incidents a feed is built from. */
export const FEED_MAX_INCIDENTS = 20;

/** One published update or postmortem attach. */
export interface FeedEntry {
  /** The incident permalink plus `#<updateId>`: an absolute IRI, stable for the life of the update. */
  id: string;
  incidentId: string;
  title: string;
  at: string;
  html: string;
}

export interface FeedInput {
  title: string;
  /** The status page address without a trailing slash; permalinks are `<siteUrl>/incidents/<id>`. */
  siteUrl: string;
  feedUrl: string;
  /** Feed-level timestamp, taken from the data so an unchanged feed keeps its bytes. */
  updatedAt: string;
  entries: readonly FeedEntry[];
}

// Characters XML 1.0 cannot carry, lone surrogates included.
const INVALID_XML_CHARS = /[^\t\n\r\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu;

function esc(value: string): string {
  return value
    .replace(INVALID_XML_CHARS, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

const utc = (iso: string): string => `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;

const STATUS_LABEL: Record<string, string> = {
  investigating: 'Investigating',
  identified: 'Identified',
  monitoring: 'Monitoring',
  resolved: 'Resolved',
  scheduled: 'Scheduled',
  completed: 'Completed',
  cancelled: 'Cancelled',
};

/** Entries for every update and postmortem of the given incidents, newest first, capped. */
export function buildFeedEntries(
  details: readonly PublicIncidentDetail[],
  policy: LinkPolicyOptions,
  siteUrl: string
): FeedEntry[] {
  const entries: FeedEntry[] = [];
  for (const { incident, postmortem } of details) {
    const permalink = `${siteUrl}/incidents/${incident.id}`;
    const prefix = incident.impact === 'none' ? '' : `[${incident.impact}] `;
    const heading = (label: string, at: string) => `${prefix}${incident.title}: ${label} (${utc(at)})`;
    for (const update of incident.updates) {
      entries.push({
        id: `${permalink}#${update.id}`,
        incidentId: incident.id,
        title: heading(STATUS_LABEL[update.status] ?? update.status, update.at),
        at: update.at,
        html: renderMarkdownHtml(parseMarkdown(update.body, policy)),
      });
    }
    if (postmortem?.publishedAt) {
      // The link goes through the page's classifier; a rejected URL leaves the entry with its text only.
      const decision = postmortem.url ? classifyLink(postmortem.url, policy) : null;
      const link = decision?.allowed
        ? `<p><a href="${esc(decision.href)}" rel="noopener noreferrer nofollow">Postmortem</a> (${esc(decision.host)})</p>`
        : '';
      entries.push({
        id: `${permalink}#postmortem`,
        incidentId: incident.id,
        title: heading('Postmortem', postmortem.publishedAt),
        at: postmortem.publishedAt,
        html: (postmortem.body ? renderMarkdownHtml(parseMarkdown(postmortem.body, policy)) : '') + link,
      });
    }
  }
  return entries.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : a.id < b.id ? -1 : 1)).slice(0, FEED_MAX_ENTRIES);
}

const newestIds = (rows: PublicIncidentsIndex['incidents']): string[] =>
  [...rows]
    .sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : a.id < b.id ? -1 : 1))
    .slice(0, FEED_MAX_INCIDENTS)
    .map(row => row.id);

/** The incidents a feed reads, most recently updated first. */
export function feedIncidentIds(index: PublicIncidentsIndex): string[] {
  return newestIds(index.incidents);
}

/** Like feedIncidentIds, kept to incidents on any of `slugs`; filtered before the cap so a busy hub cannot crowd them out. */
export function feedIncidentIdsFor(index: PublicIncidentsIndex, slugs: readonly string[]): string[] {
  const wanted = new Set(slugs);
  return newestIds(index.incidents.filter(row => row.components.some(component => wanted.has(component.slug))));
}

/** Both the app route and the status site build their feeds through this, so the two never drift. */
export function buildFeedInput(
  summary: PublicSummary,
  index: PublicIncidentsIndex,
  details: readonly PublicIncidentDetail[],
  siteUrl: string,
  feedUrl: string
): FeedInput {
  const entries = buildFeedEntries(
    details,
    { linkHosts: summary.page.linkHosts, supportEmail: summary.page.supportEmail },
    siteUrl
  );
  return { title: summary.page.title, siteUrl, feedUrl, updatedAt: entries[0]?.at ?? index.generatedAt, entries };
}

/** One product's feed: incidents on the hub components it depends on, linking to the hub incident pages. */
export function buildProductFeedInput(
  file: PublicEcosystemProduct,
  summary: PublicSummary,
  index: PublicIncidentsIndex,
  details: readonly PublicIncidentDetail[],
  siteUrl: string,
  feedUrl: string
): FeedInput {
  const ids = new Set(feedIncidentIdsFor(index, file.product.dependsOn));
  const entries = buildFeedEntries(
    details.filter(detail => ids.has(detail.incident.id)),
    { linkHosts: summary.page.linkHosts, supportEmail: summary.page.supportEmail },
    siteUrl
  );
  return {
    title: `${file.product.name} status`,
    siteUrl,
    feedUrl,
    updatedAt: entries[0]?.at ?? file.generatedAt,
    entries,
  };
}

const permalink = (input: FeedInput, entry: FeedEntry): string => `${input.siteUrl}/incidents/${entry.incidentId}`;
const shown = (input: FeedInput): FeedEntry[] => input.entries.slice(0, FEED_MAX_ENTRIES);

export function buildAtomFeed(input: FeedInput): string {
  const entries = shown(input).map(
    entry =>
      `  <entry>
    <id>${esc(entry.id)}</id>
    <title>${esc(entry.title)}</title>
    <link rel="alternate" type="text/html" href="${esc(permalink(input, entry))}"/>
    <published>${esc(entry.at)}</published>
    <updated>${esc(entry.at)}</updated>
    <author><name>${esc(input.title)}</name></author>
    <content type="html">${esc(entry.html)}</content>
  </entry>`
  );
  return `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <id>${esc(input.feedUrl)}</id>
  <title>${esc(input.title)}</title>
  <link rel="alternate" type="text/html" href="${esc(input.siteUrl)}"/>
  <link rel="self" type="application/atom+xml" href="${esc(input.feedUrl)}"/>
  <updated>${esc(input.updatedAt)}</updated>
  <author><name>${esc(input.title)}</name></author>
${entries.join('\n')}${entries.length > 0 ? '\n' : ''}</feed>
`;
}

export function buildRssFeed(input: FeedInput): string {
  const items = shown(input).map(
    entry =>
      `    <item>
      <title>${esc(entry.title)}</title>
      <link>${esc(permalink(input, entry))}</link>
      <guid isPermaLink="false">${esc(entry.id)}</guid>
      <pubDate>${new Date(entry.at).toUTCString()}</pubDate>
      <description>${esc(entry.html)}</description>
    </item>`
  );
  return `<?xml version="1.0" encoding="utf-8"?>
<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">
  <channel>
    <title>${esc(input.title)}</title>
    <link>${esc(input.siteUrl)}</link>
    <description>${esc(`Incidents and maintenance for ${input.title}`)}</description>
    <lastBuildDate>${new Date(input.updatedAt).toUTCString()}</lastBuildDate>
    <atom:link href="${esc(input.feedUrl)}" rel="self" type="application/rss+xml"/>
${items.join('\n')}${items.length > 0 ? '\n' : ''}  </channel>
</rss>
`;
}
