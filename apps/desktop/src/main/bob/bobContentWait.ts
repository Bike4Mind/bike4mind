import { z } from 'zod';
import { sleep, untilStopped } from './bobAbort';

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
  const start = performance.now();
  const cap = AbortSignal.timeout(wait.capMs);
  const stop = AbortSignal.any([signal, cap]);
  let last: ContentSample | undefined;
  let stableSince = start;
  try {
    for (;;) {
      const current = await untilStopped(sample, stop);
      const now = performance.now();
      if (now - start >= wait.capMs) return 'capped';
      if (!current || !last || current.textChars !== last.textChars || current.elements !== last.elements) {
        last = current;
        stableSince = now;
      }
      if (current && current.textChars > 0 && now - start >= wait.minMs && now - stableSince >= wait.quietMs) {
        return 'settled';
      }
      await sleep(wait.pollMs, stop);
    }
  } catch (error) {
    signal.throwIfAborted();
    if (cap.aborted) return 'capped';
    throw error;
  }
}
