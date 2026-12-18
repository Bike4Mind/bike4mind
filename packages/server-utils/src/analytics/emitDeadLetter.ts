import { Resource } from 'sst';
import type { OverwatchAnalyticsEvent } from '@bike4mind/common';
import { getDlqUrl } from '../utils/dlqRegistry';
import { sendToQueue } from '../utils/sqs';

// Direct links (the Stripe event Lambdas in infra/eventBus.ts) win; the web server only carries the
// dlqUrls Linkable. sst's Resource proxy throws on an unlinked key, hence the try. Throws when neither
// resolves.
export const resolveEmitDeadLetterUrl = (): string => {
  try {
    const directUrl = (Resource as unknown as { overwatchAnalyticsEmitDLQ?: { url?: string } })
      .overwatchAnalyticsEmitDLQ?.url;
    if (directUrl) return directUrl;
  } catch {
    // Not linked directly in this Lambda; fall through to the registry.
  }
  return getDlqUrl('overwatch-analytics-emit');
};

/**
 * Parks an event that ingest refused on overwatchAnalyticsEmitDLQ. The body is the raw event, exactly
 * what pages/api/overwatch/v1/events.ts queues, so an admin replay into overwatchAnalyticsQueue is a
 * normal delivery that the consumer dedups on eventId. Throws on any failure; the caller handles it.
 */
export const deadLetterEvent = async (event: OverwatchAnalyticsEvent): Promise<void> => {
  await sendToQueue(resolveEmitDeadLetterUrl(), event);
};
