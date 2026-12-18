const LEAD_MIN_WORDS = 12;
const FALLBACK_CHARS = 300;
const LEAD_MAX_CHARS = 400;
const LEAD_SENTENCES = 2;

const wordCount = (line: string): number => line.match(/[\p{L}\p{N}]+/gu)?.length ?? 0;

const cutAtWord = (text: string, max: number): string => {
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  const space = cut.lastIndexOf(' ');
  return (space > max / 2 ? cut.slice(0, space) : cut).trim();
};

/**
 * The readable start of a fetched page: skips navigation and menu lines ahead of the first real
 * paragraph, then keeps its first two sentences. Falls back to the plain start when no line
 * reads like prose.
 */
export const excerptLead = (text: string): string => {
  const lines = text.split(/\r?\n/).map(line => line.trim());
  const start = lines.findIndex(line => wordCount(line) >= LEAD_MIN_WORDS);
  if (start === -1) return text.trim().slice(0, FALLBACK_CHARS).trim();

  const body = lines
    .slice(start)
    .filter(line => line.length > 0)
    .join(' ');
  const sentences = body.split(/(?<=[.!?])\s+(?=[A-Z0-9"'(])/);
  return cutAtWord(sentences.slice(0, LEAD_SENTENCES).join(' '), LEAD_MAX_CHARS);
};
