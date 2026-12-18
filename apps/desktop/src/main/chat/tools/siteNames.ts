/**
 * Whether the user's own words name a site: its address, or a well-known name for it. Only text the
 * user typed is ever passed in; page content, tool output and file contents are never sources.
 */

/**
 * Common names to the host that name opens. A bare domain or URL in the text needs no entry. Names that are
 * ordinary English words (linear, notion, slack, outlook) stay out: those sites count only as a domain or URL.
 */
export const SITE_NAMES: Readonly<Record<string, string>> = {
  github: 'github.com',
  gmail: 'mail.google.com',
  'google calendar': 'calendar.google.com',
  'google drive': 'drive.google.com',
  'google docs': 'docs.google.com',
  figma: 'figma.com',
  linkedin: 'linkedin.com',
};

/** A URL with a scheme: only its parsed hostname counts, never a host in its path, query or fragment. */
const URL_IN_TEXT = /\bhttps?:\/\/[^\s<>"')]+/gi;

/**
 * A host written without a scheme. Not one inside another address (after / = ? & # : or a dot), not an
 * e-mail address's domain (after @), and not a user part (before @).
 */
const HOST_IN_TEXT = /(?<![\p{L}\p{N}_@.\/=?&#:-])((?:[a-z0-9-]+\.)+[a-z]{2,})(?![\p{L}\p{N}_@-])/giu;

function bare(host: string): string {
  return host.toLowerCase().replace(/^www\./, '');
}

function escapePattern(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** True when `texts` name the site served from `origin`. */
export function userNamesSite(texts: readonly string[], origin: string): boolean {
  let hostname: string;
  try {
    hostname = bare(new URL(origin).hostname);
  } catch {
    return false;
  }
  const knownNames = Object.entries(SITE_NAMES)
    .filter(([, host]) => bare(host) === hostname)
    .map(
      ([name]) =>
        new RegExp(`(?<![\\p{L}\\p{N}_@.\\/=?&#:-])${escapePattern(name)}(?![\\p{L}\\p{N}_-]|\\.[\\p{L}\\p{N}_])`, 'iu')
    );
  return texts.some(text => {
    const hosts: string[] = [];
    const withoutUrls = text.replace(URL_IN_TEXT, token => {
      try {
        hosts.push(bare(new URL(token).hostname));
      } catch {
        // Not a URL: it names nothing.
      }
      return ' ';
    });
    hosts.push(...[...withoutUrls.matchAll(HOST_IN_TEXT)].map(match => bare(match[1])));
    return hosts.includes(hostname) || knownNames.some(pattern => pattern.test(withoutUrls));
  });
}
