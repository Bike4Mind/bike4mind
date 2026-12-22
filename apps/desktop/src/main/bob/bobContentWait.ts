import { z } from 'zod';
import { sleep } from './bobAbort';

export interface ContentWait {
  minMs: number;
  quietMs: number;
  capMs: number;
  pollMs: number;
}

export const contentSampleSchema = z.object({ textChars: z.number(), elements: z.number() });
export type ContentSample = z.infer<typeof contentSampleSchema>;

export const CONTENT_SAMPLE = `(() => ({
  textChars: (document.body ? document.body.innerText || '' : '').trim().length,
  elements: document.getElementsByTagName('*').length
}))()`;

/**
 * Waits until the page has text and neither its text length nor its element count has changed for
 * `quietMs`, never less than `minMs` and never more than `capMs`. Any text is not enough: a consent
 * banner or a loading skeleton renders long before the page behind it.
 */
export async function waitForContent(
  sample: () => Promise<ContentSample | undefined>,
  wait: ContentWait,
  signal: AbortSignal
): Promise<'settled' | 'capped'> {
  const start = Date.now();
  let last: ContentSample | undefined;
  let stableSince = start;
  for (;;) {
    const current = await sample();
    const now = Date.now();
    if (!current || !last || current.textChars !== last.textChars || current.elements !== last.elements) {
      last = current;
      stableSince = now;
    }
    if (current && current.textChars > 0 && now - start >= wait.minMs && now - stableSince >= wait.quietMs) {
      return 'settled';
    }
    if (now - start >= wait.capMs) return 'capped';
    await sleep(wait.pollMs, signal);
  }
}
