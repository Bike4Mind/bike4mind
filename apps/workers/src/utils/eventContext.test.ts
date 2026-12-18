import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { EventBridgeEvent } from 'aws-lambda';
import { EmptyConversationError } from '@bike4mind/common';
import { BadRequestError } from '@bike4mind/utils';

const h = vi.hoisted(() => ({
  warn: vi.fn(),
  error: vi.fn(),
}));

vi.mock('@bike4mind/observability', () => ({
  Logger: class {
    info = vi.fn();
    debug = vi.fn();
    warn = h.warn;
    error = h.error;
    updateMetadata = vi.fn();
  },
}));
vi.mock('@bike4mind/database', () => ({ connectDB: vi.fn(async () => undefined) }));
vi.mock('@bike4mind/server-utils/utils/config', () => ({
  Config: { MONGODB_URI: 'mongodb://localhost/%STAGE%', STAGE: 'test' },
}));
vi.mock('@bike4mind/server-utils/organizations/registerOrgAlertObserver', () => ({
  registerOrgAlertObserver: vi.fn(),
}));

import { withEventContext } from './eventContext';

const event = {
  id: 'event-1',
  version: '0',
  account: 'account',
  time: '2026-01-01T00:00:00Z',
  region: 'region',
  resources: [],
  source: 'test',
  'detail-type': 'session.summarize',
  detail: { sessionId: 'session-1' },
};

const wrap = (error: unknown) =>
  withEventContext(async () => {
    throw error;
  });

describe('withEventContext', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // The request is unreadable to every model: an async retry reproduces it and then parks the event
  // in the handler's DLQ, which pages as an unhandled failure.
  it('consumes an EmptyConversationError at warn instead of failing the invocation', async () => {
    await expect(wrap(new EmptyConversationError())(event)).resolves.toBeUndefined();

    expect(h.warn).toHaveBeenCalledWith(
      expect.stringContaining('session.summarize'),
      expect.objectContaining({ error: expect.any(EmptyConversationError) })
    );
    expect(h.error).not.toHaveBeenCalled();
  });

  it('still fails the invocation for any other 4xx, logged at warn', async () => {
    const error = new BadRequestError('bad input');

    await expect(wrap(error)(event)).rejects.toBe(error);

    expect(h.warn).toHaveBeenCalled();
    expect(h.error).not.toHaveBeenCalled();
  });

  it('still fails the invocation for an unexpected error, logged at error', async () => {
    const error = new Error('boom');

    await expect(wrap(error)(event)).rejects.toBe(error);

    expect(h.error).toHaveBeenCalled();
  });
});

describe('EventBridge handler context', () => {
  it('forwards stable event ID without changing event name or properties', async () => {
    const callback = vi.fn().mockResolvedValue(undefined);
    const detail = { requestId: 'quest-correlation' };
    const event = { id: 'delivery-identity', 'detail-type': 'test-event', detail } as EventBridgeEvent<
      string,
      typeof detail
    >;
    await withEventContext(callback)(event);
    expect(callback).toHaveBeenCalledWith(
      { event: 'test-event', eventId: 'delivery-identity', properties: detail },
      expect.anything()
    );
  });
});
