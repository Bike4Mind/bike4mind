import type { Logger } from '@bike4mind/observability';
import { TiktokenTokenizer } from '../tokenCounting';
import { CHARS_PER_TOKEN } from './contextBudget';

export type TokenCounter = (text: string) => Promise<number>;

/** BPE is quadratic within an unbroken run such as base64, so text is only ever encoded in windows. */
const COUNT_WINDOW_CHARS = 4_000;

/** Below this an embedded asset is an icon, cheap enough to leave as the author wrote it. */
const MIN_OMITTED_BASE64_CHARS = 2_000;

// Every quantifier before the payload is bounded so a file full of "data:" cannot backtrack.
// Narrower than the search index's data-URL pattern in fab-pipeline's chunker (it drops any size);
// keep the two in step when changing what counts as embedded data.
const EMBEDDED_DATA_URI = new RegExp(
  `data:([\\w.+/-]{1,100})(?:;[\\w.=-]{1,100}){0,5};base64,[A-Za-z0-9+/]{${MIN_OMITTED_BASE64_CHARS},}={0,2}`,
  'g'
);

let sharedTokenizer: TiktokenTokenizer | undefined;

/** One tokenizer per process: its encoder cache is per instance, so each extra instance holds another encoder. */
export const getSharedTokenizer = (logger: Logger) => (sharedTokenizer ??= new TiktokenTokenizer({ logger }));

/**
 * Counts in raw tiktoken units, deliberately without tokenEstimateMultiplier: scaled by it, ordinary
 * prose on recent Claude models would be cut well before the character budget it has always had. The
 * cap exists to catch dense content, and assembly still enforces the window in the model's own units.
 * If tiktoken cannot load this falls back to the character estimate, so the attachment still arrives.
 */
export function attachmentTokenCounter(
  modelId: string,
  logger: Logger,
  createTokenizer = () => getSharedTokenizer(logger)
): TokenCounter {
  let hasWarned = false;
  return async text => {
    try {
      return await createTokenizer().countTokens(text, modelId, logger);
    } catch (error) {
      if (!hasWarned) {
        hasWarned = true;
        logger.warn(
          'Attachment token count fell back to the character estimate',
          error instanceof Error ? error.message : error
        );
      }
      return Math.ceil(text.length / CHARS_PER_TOKEN);
    }
  };
}

const isHighSurrogate = (code: number) => code >= 0xd800 && code <= 0xdbff;

/** `index`, moved back by one when it would split a surrogate pair. */
const safeCut = (text: string, index: number) =>
  index > 0 && index < text.length && isHighSurrogate(text.charCodeAt(index - 1)) ? index - 1 : index;

async function longestFittingPrefix(text: string, maxTokens: number, countTokens: TokenCounter): Promise<string> {
  let fits = 0;
  let tooLong = text.length;
  while (tooLong - fits > 1) {
    const middle = Math.floor((fits + tooLong) / 2);
    if ((await countTokens(text.slice(0, middle))) <= maxTokens) fits = middle;
    else tooLong = middle;
  }
  return text.slice(0, safeCut(text, fits));
}

/**
 * The longest head of `text` within both limits, and what it costs. The character limit comes first
 * because it is free and bounds how much is encoded; the token limit is what holds dense content
 * (base64, CJK, minified code) to the budget. Tokens are summed per window, so the total is
 * approximate by a token or so at each window boundary.
 */
export async function headWithinBudget(
  text: string,
  { maxChars, maxTokens }: { maxChars: number; maxTokens: number },
  countTokens: TokenCounter
): Promise<{ head: string; tokens: number }> {
  const candidate = text.slice(0, safeCut(text, Math.max(0, Math.floor(maxChars))));
  let tokens = 0;
  let start = 0;
  while (start < candidate.length) {
    const end = safeCut(candidate, Math.min(start + COUNT_WINDOW_CHARS, candidate.length));
    const window = candidate.slice(start, end);
    const windowTokens = await countTokens(window);
    if (tokens + windowTokens > maxTokens) {
      const tail = await longestFittingPrefix(window, maxTokens - tokens, countTokens);
      return { head: candidate.slice(0, start) + tail, tokens: maxTokens };
    }
    tokens += windowTokens;
    start = end;
  }
  return { head: candidate, tokens };
}

/**
 * Replaces large base64 data URIs with a short placeholder. As text they tell the model nothing and
 * cost about a token per character, crowding out the page around them. The search index drops them too
 * (see the DATA_URL_OMITTED replacement in fab-pipeline's chunker).
 */
export function omitEmbeddedData(html: string): { content: string; omittedCount: number } {
  let omittedCount = 0;
  const content = html.replace(EMBEDDED_DATA_URI, (_match, mimeType: string) => {
    omittedCount += 1;
    return `[${mimeType} data omitted]`;
  });
  return { content, omittedCount };
}
