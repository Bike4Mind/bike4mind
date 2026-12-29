import { AppFile } from '@bike4mind/database/models/content/AppFileModel';
import { Organization } from '@bike4mind/database/models/infra/admin/OrganizationModel';
import type { PublishedAs } from '@bike4mind/common';
import { appFileKeyToCdnPath } from '@bike4mind/server-utils/utils/appFileProxy';
import { officialFeedPath } from '@client/app/utils/officialFeedPath';
import { pickSharedByName } from '@client/app/utils/shareFooter';
import { loadLiveOwner } from './loadLiveOwner';
import { escapeHtml } from '@bike4mind/server-utils/services/publish/viewerSecurity';

export interface OfficialByline {
  organizationName: string;
  /** Absolute, or root-relative on stages that proxy app files through the app. */
  logoUrl?: string;
  /** Absent when the author's account is gone, banned or suspended, or has no public name. */
  authorName?: string;
  /** The organization's feed; absent on an organization that has no address yet. */
  feedPath?: string;
}

/** Height of the bar above the framed page; the frame gives up the same amount. */
export const OFFICIAL_BAR_HEIGHT_PX = 56;

/**
 * Who an official post is credited to, or null for a personal page. Whether the post may be served at all is
 * loadLivePublisher's call; this only reads what the byline shows.
 */
export async function loadOfficialByline(page: {
  ownerId: string;
  scopeId: string;
  publishedAs: PublishedAs | null | undefined;
}): Promise<OfficialByline | null> {
  if (page.publishedAs !== 'organization') return null;
  const [organization, author] = await Promise.all([
    Organization.findById(page.scopeId)
      .select('name slug logoFileId')
      .lean<{ name: string; slug?: string; logoFileId?: unknown } | null>(),
    loadLiveOwner(page.ownerId),
  ]);
  if (!organization) return null;
  return {
    organizationName: organization.name,
    logoUrl: await loadOrganizationLogoUrl(organization.logoFileId),
    authorName: pickSharedByName(author),
    feedPath: organization.slug ? officialFeedPath(organization.slug) : undefined,
  };
}

/** Public URL of an organization's logo: absolute, or root-relative on stages that proxy app files through the app. */
export async function loadOrganizationLogoUrl(logoFileId: unknown): Promise<string | undefined> {
  const cdnBase = process.env.NEXT_PUBLIC_CDN_URL;
  if (!logoFileId || !cdnBase) return undefined;
  const logo = await AppFile.findById(logoFileId).select('path').lean<{ path?: string } | null>();
  return logo?.path ? `${cdnBase}/${appFileKeyToCdnPath(logo.path)}` : undefined;
}

/** A logo's origin for `img-src`, or '' when the page's own origin serves it. */
export function logoOriginOf(logoUrl: string | undefined): string {
  return logoUrl && URL.canParse(logoUrl) ? new URL(logoUrl).origin : '';
}

export function officialLogoOrigin(byline: OfficialByline | null): string {
  return logoOriginOf(byline?.logoUrl);
}

export const VERIFIED_CHECK =
  '<svg class="b4m-by-check" viewBox="0 0 24 24" role="img" aria-label="Verified organization" fill="currentColor"><path d="M23 11.99l-2.44-2.79.34-3.69-3.61-.82L15.4 1.5 12 2.96 8.6 1.5 6.71 4.69 3.1 5.5l.34 3.7L1 11.99l2.44 2.79-.34 3.7 3.61.82 1.89 3.2 3.4-1.47 3.4 1.46 1.89-3.19 3.61-.82-.34-3.69L23 11.99zm-3.95 1.48l-.56.65.08.85.18 1.95-1.9.43-.84.19-.44.74-.99 1.68-1.78-.77-.8-.34-.79.34-1.78.77-.99-1.67-.44-.74-.84-.19-1.9-.43.18-1.96.08-.85-.56-.65L3.67 12l1.29-1.48.56-.65-.09-.86-.18-1.94 1.9-.43.84-.19.44-.74.99-1.68 1.78.77.8.34.79-.34 1.78-.77.99 1.68.44.74.84.19 1.9.43-.18 1.95-.08.85.56.65L20.33 12l-1.28 1.47zm-8.96 2.21L6.3 11.88l1.48-1.49 2.31 2.32 5.85-5.87 1.48 1.49-7.33 7.35z"/></svg>';

/** Styles for renderOfficialByline; include once on any page that prints it. */
export const OFFICIAL_BYLINE_CSS = `.b4m-by{display:flex;align-items:center;gap:10px;min-width:0;font:500 13px/1.3 ui-sans-serif,system-ui,-apple-system,sans-serif}
.b4m-by-logo{width:30px;height:30px;flex:none;border-radius:8px;object-fit:cover;display:inline-flex;align-items:center;justify-content:center;
  font-weight:700;font-size:14px;background:rgba(127,127,127,.18)}
.b4m-by-id{display:flex;align-items:baseline;gap:8px;min-width:0}
.b4m-by-name{display:inline-flex;align-items:center;gap:4px;min-width:0;font-weight:700;font-size:14px}
.b4m-by a{color:inherit;text-decoration:none}
.b4m-by a:hover>span{text-decoration:underline}
.b4m-by a:focus-visible{outline:2px solid currentColor;outline-offset:3px;border-radius:4px}
.b4m-by-name>span,.b4m-by-author{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.b4m-by-author{opacity:.72}
.b4m-by-check{width:16px;height:16px;flex:none;color:#0b6bcb}
@media (prefers-color-scheme:dark){.b4m-by-check{color:#60a5fa}}
@media (max-width:600px){.b4m-by-id{flex-direction:column;gap:1px}.b4m-by-name{max-width:100%}.b4m-by-author{max-width:100%}}`;

export function renderOfficialByline({ organizationName, logoUrl, authorName, feedPath }: OfficialByline): string {
  const logo = logoUrl
    ? `<img class="b4m-by-logo" src="${escapeHtml(logoUrl)}" alt="">`
    : `<span class="b4m-by-logo" aria-hidden="true">${escapeHtml(organizationName.trim().charAt(0).toUpperCase())}</span>`;
  const author = authorName ? `<span class="b4m-by-author">by ${escapeHtml(authorName)}</span>` : '';
  const nameContent = `<span>${escapeHtml(organizationName)}</span>${VERIFIED_CHECK}`;
  const name = feedPath
    ? `<a class="b4m-by-name" href="${escapeHtml(feedPath)}" target="_top">${nameContent}</a>`
    : `<span class="b4m-by-name">${nameContent}</span>`;
  return `<div class="b4m-by" data-testid="official-byline">${logo}<span class="b4m-by-id">${name}${author}</span></div>`;
}
