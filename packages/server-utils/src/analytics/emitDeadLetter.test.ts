// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { OverwatchAnalyticsEvent } from '@bike4mind/common';

const { resource, mockGetDlqUrl, mockSendToQueue } = vi.hoisted(() => ({
  resource: { linked: undefined as { url?: string } | undefined },
  mockGetDlqUrl: vi.fn(),
  mockSendToQueue: vi.fn(),
}));

// Mirrors sst's Resource proxy, which throws on a key this Lambda is not linked to.
vi.mock('sst', () => ({
  Resource: new Proxy(
    {},
    {
      get: (_target, key) => {
        if (key === 'overwatchAnalyticsEmitDLQ' && resource.linked) return resource.linked;
        throw new Error(`"${String(key)}" is not linked`);
      },
    }
  ),
}));
vi.mock('../utils/dlqRegistry', () => ({ getDlqUrl: mockGetDlqUrl }));
vi.mock('../utils/sqs', () => ({ sendToQueue: mockSendToQueue }));

import { deadLetterEvent, resolveEmitDeadLetterUrl } from './emitDeadLetter';

const LINKED_URL = 'https://sqs.us-east-2.amazonaws.com/123456789/linked-overwatchAnalyticsEmitDLQ';
const REGISTRY_URL = 'https://sqs.us-east-2.amazonaws.com/123456789/registry-overwatchAnalyticsEmitDLQ';

const event: OverwatchAnalyticsEvent = {
  eventId: 'a9c3e930-1d8e-4bb0-84be-758d04f14c2e',
  schemaVersion: 1,
  productId: 'widgets',
  timestamp: '2026-12-01T00:00:00.000Z',
  userId: 'u',
  sessionId: 's',
  event: 'purchase',
} as OverwatchAnalyticsEvent;

beforeEach(() => {
  resource.linked = undefined;
  mockGetDlqUrl.mockReset().mockReturnValue(REGISTRY_URL);
  mockSendToQueue.mockReset().mockResolvedValue('message-id');
});

describe('resolveEmitDeadLetterUrl', () => {
  it('prefers the directly linked queue and skips the registry', () => {
    resource.linked = { url: LINKED_URL };
    expect(resolveEmitDeadLetterUrl()).toBe(LINKED_URL);
    expect(mockGetDlqUrl).not.toHaveBeenCalled();
  });

  it('falls back to the dlqUrls registry when the queue is not linked', () => {
    expect(resolveEmitDeadLetterUrl()).toBe(REGISTRY_URL);
    expect(mockGetDlqUrl).toHaveBeenCalledTimes(1);
    expect(mockGetDlqUrl).toHaveBeenCalledWith('overwatch-analytics-emit');
  });

  it('falls back to the registry when the link carries no url', () => {
    resource.linked = {};
    expect(resolveEmitDeadLetterUrl()).toBe(REGISTRY_URL);
    expect(mockGetDlqUrl).toHaveBeenCalledTimes(1);
  });

  it('throws when neither the link nor the registry resolves', () => {
    mockGetDlqUrl.mockImplementation(() => {
      throw new Error('DLQ URL not found for overwatch-analytics-emit');
    });
    expect(() => resolveEmitDeadLetterUrl()).toThrow('overwatch-analytics-emit');
  });
});

describe('deadLetterEvent', () => {
  it('sends the raw event, with no envelope, to the resolved queue', async () => {
    resource.linked = { url: LINKED_URL };
    await deadLetterEvent(event);
    expect(mockSendToQueue).toHaveBeenCalledTimes(1);
    expect(mockSendToQueue).toHaveBeenCalledWith(LINKED_URL, event);
  });

  it('rejects when the send fails, and sends nothing when no url resolves', async () => {
    mockSendToQueue.mockRejectedValueOnce(new Error('AccessDenied'));
    await expect(deadLetterEvent(event)).rejects.toThrow('AccessDenied');

    mockSendToQueue.mockClear();
    mockGetDlqUrl.mockImplementation(() => {
      throw new Error('DLQ URL not found');
    });
    await expect(deadLetterEvent(event)).rejects.toThrow('DLQ URL not found');
    expect(mockSendToQueue).not.toHaveBeenCalled();
  });
});
