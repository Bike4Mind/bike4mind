import { describe, expect, it } from 'vitest';
import { dlqFailureSignature, rowFailure } from '@bike4mind/server-utils/utils/dlqMessageRow';
import { recordedFailureSignature } from './failureSignature';

describe('recordedFailureSignature', () => {
  it('matches the group the admin listing shows the message in', () => {
    const recorded = {
      queueLabel: 'q',
      messageId: 'm',
      errorType: 'Error',
      errorMessage: 'Quest 6650a1b2c3d4e5f6a7b8c9d0 failed',
      category: 'bug' as const,
      failedAt: new Date(),
      consumerVersion: '$LATEST',
    };
    expect(recordedFailureSignature(recorded)).toBe(dlqFailureSignature(rowFailure({}, recorded)));
    expect(recordedFailureSignature(recorded)).toMatch(/^[0-9a-f]{16}$/);
  });
});
