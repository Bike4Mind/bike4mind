/**
 * A text-level split of a shell command the scan could not read (parse failure, deadline, or longer
 * than the scan accepts), so the floor and the user's ask and deny rules can still see each part.
 * It knows nothing of quoting or nesting: a part may carry a stray quote, so callers also try the
 * quote-stripped form. It over-matches on purpose, since a false hit only asks.
 */
export function unreadShellParts(script: string): string[] {
  return script
    .split(/&&|\|\||\$\(|[;&|\n`()]/)
    .map(part => part.trim())
    .filter(part => part.length > 0);
}

/** `part` as the shell would read it once its quotes and backslashes are removed. */
export const withoutQuotes = (part: string): string => part.replace(/["'\\]/g, '');
