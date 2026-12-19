/** utm_source / utm_medium for newsletter links; `newsletter` is an Email source in product attribution. */
export const NEWSLETTER_UTM_SOURCE = 'newsletter';
export const NEWSLETTER_UTM_MEDIUM = 'email';

export interface UtmOptions {
  campaign?: string;
  /** The link's slot (cta, in-brief, feature-1, ...); kept out when the URL already carries one. */
  content?: string;
  source?: string;
  medium?: string;
}

/** Lowercase, runs of anything but a-z0-9 become one hyphen, no hyphen at either end. */
export function slugifyCampaign(campaign: string): string {
  return campaign
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
}

/**
 * Tags an absolute http(s) URL: source, medium and campaign are set and replace inherited values,
 * utm_content is the slot unless the URL already has one. Tokens, mailto: and anything
 * unparseable come back unchanged.
 */
export function addUtm(url: string, options: UtmOptions = {}): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return url;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return url;
  parsed.searchParams.set('utm_source', options.source ?? NEWSLETTER_UTM_SOURCE);
  parsed.searchParams.set('utm_medium', options.medium ?? NEWSLETTER_UTM_MEDIUM);
  const campaign = slugifyCampaign(options.campaign ?? '');
  if (campaign) parsed.searchParams.set('utm_campaign', campaign);
  else parsed.searchParams.delete('utm_campaign');
  const content = slugifyCampaign(options.content ?? '');
  if (content && !parsed.searchParams.has('utm_content')) parsed.searchParams.set('utm_content', content);
  return parsed.toString();
}

/** A URL as a reader should see it: no scheme, no utm_* parameters, no lone trailing slash. */
export function displayUrl(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return url;
  }
  for (const key of [...parsed.searchParams.keys()]) {
    if (key.startsWith('utm_')) parsed.searchParams.delete(key);
  }
  const pathname = parsed.pathname === '/' ? '' : parsed.pathname;
  return `${parsed.host}${pathname}${parsed.search}${parsed.hash}`;
}

/** Visible text for a "visit" link: the display URL, or the host alone when the rest is over 24 characters. */
export function shortLinkText(url: string): string {
  const full = displayUrl(url);
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return full;
  }
  return full.length - parsed.host.length > 24 ? parsed.host : full;
}
