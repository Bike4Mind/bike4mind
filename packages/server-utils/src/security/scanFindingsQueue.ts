import { Resource } from 'sst';
import { contributedSourceQueueName, getSourceQueueUrl } from '../utils/dlqRegistry';

/** The contributed queue pair that receives security scan findings, when a package declares one. */
export const SCAN_FINDINGS_QUEUE = 'secopsTriageQueue';

/**
 * The scan findings queue URL, or undefined when no package contributes the pair. A Lambda that
 * links the queue itself (cloud scan, infra/cron.ts) reads it directly; the web Lambda reads the
 * sourceQueueUrls Linkable (infra/web.ts). Throws when the pair is registered but its URL is not linked.
 */
export function scanFindingsQueueUrl(): string | undefined {
  try {
    const direct = (Resource as unknown as Record<string, { url?: string } | undefined>)[SCAN_FINDINGS_QUEUE]?.url;
    if (direct) return direct;
  } catch {
    // sst's Resource throws on an unlinked key.
  }
  let name: ReturnType<typeof contributedSourceQueueName>;
  try {
    name = contributedSourceQueueName(SCAN_FINDINGS_QUEUE);
  } catch {
    return undefined;
  }
  return getSourceQueueUrl(name);
}
