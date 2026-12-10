/** The rule a signed-in-site card saves for "Always allow this site", and its host. */
const SITE_RULE = /^BrowserSite\(domain:([^\s*/()]+)\)$/;

export function signedInSiteRule(host: string): string {
  return `BrowserSite(domain:${host})`;
}

/** The host of a saved signed-in-site rule, or null for any other rule (including a wildcard host). */
export function signedInSiteOf(rule: string): string | null {
  return SITE_RULE.exec(rule.trim())?.[1] ?? null;
}
