const MAX_NAME_LENGTH = 40;

/**
 * Reduces a typed name to letters, digits, spaces, apostrophes, hyphens and periods, so it cannot carry
 * instructions or markup into the agent's context. Null when nothing is left.
 */
export function cleanSpokenName(raw: string | null | undefined): string | null {
  if (!raw) return null;
  // Phone keyboards type a curly apostrophe, which the filter below would otherwise drop.
  const cleaned = raw
    .replace(/\u2019/g, "'")
    .replace(/\s+/g, ' ')
    .replace(/[^\p{L}\p{N} '.-]/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
  const capped = Array.from(cleaned).slice(0, MAX_NAME_LENGTH).join('').trim();
  return capped || null;
}

/** What the agent is told once per call about the names in play; null when neither is known. */
export function callIntroNote(opts: { assistantName?: string | null; userName?: string | null }): string | null {
  const assistantName = cleanSpokenName(opts.assistantName);
  const userName = cleanSpokenName(opts.userName);
  const sentences: string[] = [];
  if (assistantName) sentences.push(`The user calls you "${assistantName}". Answer to that name.`);
  if (userName) sentences.push(`The user's name is "${userName}". Use it sparingly.`);
  return sentences.length > 0 ? sentences.join(' ') : null;
}
