import { escapeHtml } from '@bike4mind/server-utils/services/publish/viewerSecurity';
import { escapeXml } from '@client/app/seo/crawlPolicy';
import { officialFeedPath, officialFeedRssPath } from '@client/app/utils/officialFeedPath';
import { VERIFIED_CHECK } from './officialByline';
import type { OfficialFeed, OfficialFeedPost } from './officialFeed';

// Material "rss_feed", inlined because the page's CSP allows no icon font.
const RSS_ICON =
  '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" fill="currentColor"><circle cx="6.18" cy="17.82" r="2.18"/><path d="M4 4.44v2.83c7.03 0 12.73 5.7 12.73 12.73h2.83c0-8.59-6.97-15.56-15.56-15.56zm0 5.66v2.83c3.9 0 7.07 3.17 7.07 7.07h2.83c0-5.47-4.43-9.9-9.9-9.9z"/></svg>';

const FEED_CSS = `
:root{color-scheme:light dark;--bg:#f6f8fa;--line:#e1e6eb;--ink:#111a20;--ink2:#4b5a65;--ink3:#5d6b77;--solid:#0b6bcb;--check:#0b6bcb}
@media (prefers-color-scheme:dark){:root{--bg:#0f1214;--line:#2a3238;--ink:#eef2f5;--ink2:#a9b4bc;--ink3:#84919a;--solid:#3b82f6;--check:#60a5fa}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--ink);font:1rem/1.55 "Libre Franklin",ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;overflow-wrap:anywhere}
a{color:inherit;text-decoration:none}
a:focus-visible{outline:2px solid var(--solid);outline-offset:4px;border-radius:4px}
.wrap{max-width:55rem;margin:0 auto;padding:3.5rem 1.5rem 4.5rem}
.org{display:flex;align-items:center;gap:1.25rem}
.logo{width:4.25rem;height:4.25rem;flex:none;border-radius:1rem;object-fit:cover;display:flex;align-items:center;justify-content:center;background:#12384a;color:#fff;font-weight:800;font-size:1.75rem}
.org-id{flex:1;min-width:0}
h1{margin:0;font-size:2.125rem;line-height:1.15;font-weight:800;letter-spacing:-.02em}
h1 .last{display:inline-block;max-width:100%}
h1 .b4m-by-check{width:1.5rem;height:1.5rem;margin-left:.4rem;vertical-align:-.2rem;color:var(--check)}
.org-id p{margin:.35rem 0 0;color:var(--ink2)}
.rss{display:inline-flex;align-items:center;gap:.4rem;flex:none;padding:.5rem .8rem;border:1px solid var(--line);border-radius:.5rem;font-size:.875rem;font-weight:600}
.rss:hover{border-color:var(--ink3)}
h2,h3{margin:0;text-wrap:balance}
.post p,.lead p{margin:.5rem 0 0;color:var(--ink2)}
.lead:hover h2,.lead:focus-visible h2,.post:hover h2,.post:focus-visible h2{text-decoration:underline;text-decoration-thickness:2px;text-underline-offset:.15em}
.lead{display:block;margin:2.75rem 0 .75rem;padding:2rem 0;border-top:3px solid var(--ink);border-bottom:1px solid var(--line)}
.lead h2{font-size:2.5rem;line-height:1.12;font-weight:800;letter-spacing:-.025em}
.lead p{font-size:1.125rem;max-width:64ch}
.list{list-style:none;margin:0;padding:0}
.list.later{margin-top:2.75rem;border-top:3px solid var(--ink)}
.post{display:grid;grid-template-columns:7.5rem 1fr;gap:1.5rem;padding:1.625rem 0;border-bottom:1px solid var(--line)}
.post h2{font-size:1.3125rem;line-height:1.3;font-weight:700}
.post p{max-width:62ch}
.meta{font-size:.875rem;color:var(--ink3)}
.lead .meta,.post .by{margin-top:.75rem}
.meta b{color:var(--ink2);font-weight:600}
.post time{padding-top:.3rem}
.pager{display:flex;justify-content:space-between;gap:1rem;margin-top:1.75rem;font-weight:600;color:var(--solid)}
.pager a:hover{text-decoration:underline}
.pager .older{margin-left:auto}
.empty{margin-top:2.75rem;padding:3.5rem 0;border-top:3px solid var(--ink)}
.empty h2{font-size:1.625rem}
.empty p{margin:.5rem 0 0;color:var(--ink2)}
footer{margin-top:3.5rem;font-size:.875rem;color:var(--ink3)}
footer a:hover{text-decoration:underline}
@media (max-width:600px){
.wrap{padding:1.75rem 1.125rem 3rem}
.org{gap:.875rem;flex-wrap:wrap}
.logo{width:3.25rem;height:3.25rem;border-radius:.75rem;font-size:1.375rem}
h1{font-size:1.625rem}
.lead h2{font-size:1.8125rem}
.lead p{font-size:1rem}
.post{grid-template-columns:1fr;gap:.25rem}
.post h2{font-size:1.1875rem}
}`;

const DATE_FORMAT = new Intl.DateTimeFormat('en-US', {
  month: 'short',
  day: 'numeric',
  year: 'numeric',
  timeZone: 'UTC',
});

const timeTag = (date: Date, className = ''): string =>
  `<time${className ? ` class="${className}"` : ''} datetime="${date.toISOString()}">${DATE_FORMAT.format(date)}</time>`;

/** The last word and the check are one inline block, so the check never wraps onto a line of its own. */
function nameWithCheck(name: string): string {
  const words = name.trim().split(/\s+/);
  const last = words.pop() ?? '';
  return `${escapeHtml(words.map(word => `${word} `).join(''))}<span class="last">${escapeHtml(last)}${VERIFIED_CHECK}</span>`;
}

const paragraph = (text?: string): string => (text ? `<p>${escapeHtml(text)}</p>` : '');

function renderLead(post: OfficialFeedPost): string {
  const author = post.authorName ? `by <b>${escapeHtml(post.authorName)}</b> &middot; ` : '';
  return `<a class="lead" href="${escapeHtml(post.path)}" data-testid="org-feed-lead"><h2>${escapeHtml(post.title)}</h2>${paragraph(
    post.description
  )}<div class="meta">${author}${timeTag(post.publishedAt)}</div></a>`;
}

function renderPost(post: OfficialFeedPost): string {
  const author = post.authorName ? `<div class="meta by">by <b>${escapeHtml(post.authorName)}</b></div>` : '';
  return `<li><a class="post" href="${escapeHtml(post.path)}" data-testid="org-feed-post">${timeTag(
    post.publishedAt,
    'meta'
  )}<div><h2>${escapeHtml(post.title)}</h2>${paragraph(post.description)}${author}</div></a></li>`;
}

function renderPosts(feed: OfficialFeed): string {
  if (feed.posts.length === 0) {
    return `<div class="empty" data-testid="org-feed-empty"><h2>No posts yet</h2><p>New posts from ${escapeHtml(
      feed.organizationName
    )} will appear here.</p></div>`;
  }
  // Only the newest post of all is shown large, so older pages are a plain list.
  const lead = feed.page === 1 ? renderLead(feed.posts[0]) : '';
  const rest = lead ? feed.posts.slice(1) : feed.posts;
  const list = rest.length ? `<ul class="list${lead ? '' : ' later'}">${rest.map(renderPost).join('')}</ul>` : '';
  return lead + list;
}

function renderPager({ slug, page, hasOlder }: OfficialFeed): string {
  if (page === 1 && !hasOlder) return '';
  const newer = page > 1 ? `<a rel="prev" href="${officialFeedPath(slug, page - 1)}">&larr; Newer posts</a>` : '';
  const older = hasOlder
    ? `<a class="older" rel="next" href="${officialFeedPath(slug, page + 1)}">Older posts &rarr;</a>`
    : '';
  return `<nav class="pager" aria-label="Posts">${newer}${older}</nav>`;
}

export interface FeedSite {
  /** Origin the page is served from, without a trailing slash. */
  origin: string;
  brandName: string;
  /** Where "Published with {brand}" leads. */
  brandUrl: string;
}

/** The public feed page. It carries no script, so everything on it works from links alone. */
export function renderOfficialFeedPage(feed: OfficialFeed, { origin, brandName, brandUrl }: FeedSite): string {
  const name = escapeHtml(feed.organizationName);
  const title = `${name} - Posts`;
  const summary = escapeHtml(feed.description ?? `Posts from ${feed.organizationName}`);
  const url = escapeHtml(origin + officialFeedPath(feed.slug, feed.page));
  const logo = feed.logoUrl
    ? `<img class="logo" src="${escapeHtml(feed.logoUrl)}" alt="">`
    : `<span class="logo" aria-hidden="true">${escapeHtml(feed.organizationName.trim().charAt(0).toUpperCase())}</span>`;
  const image = feed.logoUrl
    ? `\n<meta property="og:image" content="${escapeHtml(new URL(feed.logoUrl, origin).href)}">`
    : '';
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<meta name="description" content="${summary}">
<link rel="canonical" href="${url}">
<link rel="alternate" type="application/rss+xml" title="${title}" href="${escapeHtml(origin + officialFeedRssPath(feed.slug))}">
<meta property="og:type" content="website">
<meta property="og:site_name" content="${escapeHtml(brandName)}">
<meta property="og:title" content="${title}">
<meta property="og:description" content="${summary}">
<meta property="og:url" content="${url}">${image}
<meta name="twitter:card" content="summary">
<style>${FEED_CSS}</style>
</head>
<body>
<div class="wrap" data-testid="org-feed">
<header class="org">${logo}<div class="org-id"><h1>${nameWithCheck(feed.organizationName)}</h1>${paragraph(
    feed.description
  )}</div><a class="rss" href="${officialFeedRssPath(feed.slug)}">${RSS_ICON}RSS</a></header>
<main>${renderPosts(feed)}${renderPager(feed)}</main>
<footer><a href="${escapeHtml(brandUrl)}">Published with ${escapeHtml(brandName)}</a></footer>
</div>
</body>
</html>`;
}

// XML 1.0 has no way to write these, even escaped; one in a title would make the whole feed unreadable.
// eslint-disable-next-line no-control-regex
const XML_FORBIDDEN = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g;
const xmlText = (value: string): string => escapeXml(value.replace(XML_FORBIDDEN, '').toWellFormed());

/** RSS 2.0 for the newest posts. */
export function renderOfficialFeedRss(feed: OfficialFeed, origin: string): string {
  const items = feed.posts.map(post => {
    const link = xmlText(origin + post.path);
    return `<item>
<title>${xmlText(post.title)}</title>
<link>${link}</link>
<guid isPermaLink="true">${link}</guid>
<pubDate>${post.publishedAt.toUTCString()}</pubDate>${
      post.authorName ? `\n<dc:creator>${xmlText(post.authorName)}</dc:creator>` : ''
    }${post.description ? `\n<description>${xmlText(post.description)}</description>` : ''}
</item>
`;
  });
  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom" xmlns:dc="http://purl.org/dc/elements/1.1/">
<channel>
<title>${xmlText(feed.organizationName)}</title>
<link>${xmlText(origin + officialFeedPath(feed.slug))}</link>
<description>${xmlText(feed.description ?? `Posts from ${feed.organizationName}`)}</description>
<atom:link href="${xmlText(origin + officialFeedRssPath(feed.slug))}" rel="self" type="application/rss+xml"/>
${items.join('')}</channel>
</rss>
`;
}
