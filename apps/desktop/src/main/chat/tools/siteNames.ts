/**
 * Whether the user's own words name a site: its address, or a well-known name for it. Only text the
 * user typed is ever passed in; page content, tool output and file contents are never sources.
 */

/** Common names to the host that name opens. A bare domain or URL in the text needs no entry. */
export const SITE_NAMES: Readonly<Record<string, string>> = {
  github: 'github.com',
  gmail: 'mail.google.com',
  'google calendar': 'calendar.google.com',
  'google drive': 'drive.google.com',
  'google docs': 'docs.google.com',
  slack: 'app.slack.com',
  linear: 'linear.app',
  notion: 'notion.so',
  figma: 'figma.com',
  linkedin: 'linkedin.com',
  outlook: 'outlook.office.com',
};

/** A host written in the text, but not the domain of an e-mail address. */
const HOST_IN_TEXT = /(?<![@\w.-])(?:https?:\/\/)?((?:[a-z0-9-]+\.)+[a-z]{2,})(?![\w-])/gi;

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
    .map(([name]) => new RegExp(`(?<![\\w@.-])${escapePattern(name)}(?![\\w-]|\\.\\w)`, 'i'));
  return texts.some(
    text =>
      [...text.matchAll(HOST_IN_TEXT)].some(match => bare(match[1]) === hostname) ||
      knownNames.some(pattern => pattern.test(text))
  );
}
