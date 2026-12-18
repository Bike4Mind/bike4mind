import type { IDlqFailure } from '@bike4mind/database';
import { dlqFailureSignature } from '@bike4mind/server-utils/utils/dlqMessageRow';

/** The same signature the admin dead-letter listing groups a recorded failure under. */
export const recordedFailureSignature = (failure: Pick<IDlqFailure, 'errorMessage' | 'category'>): string =>
  dlqFailureSignature({ errorMessage: failure.errorMessage, category: failure.category, source: 'recorded' });
