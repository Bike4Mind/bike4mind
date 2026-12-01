import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import { WebhookDeliveryStatus } from '@bike4mind/common';
import { createMongoServer, MONGO_TEST_TIMEOUT_MS } from '../../../__test__/createMongoServer';
import WebhookDelivery, { webhookDeliveryRepository } from './WebhookDeliveryModel';

const base = {
  deliveryId: 'del-1',
  organizationId: 'org-1',
  subscriptionId: 'sub-1',
  userId: 'user-1',
  eventType: 'push',
  repository: 'acme/repo',
  correlationId: 'corr-1',
};

const failed = (retryCount: number, errorMessage = 'HTTP 500: Server error') => ({
  ...base,
  status: WebhookDeliveryStatus.Failed,
  processingDurationMs: 10,
  errorMessage,
  retryCount,
  payload: { action: 'opened' },
  targetUrl: 'https://hooks.example.com/endpoint',
});

const success = (retryCount: number) => ({
  ...base,
  status: WebhookDeliveryStatus.Success,
  processingDurationMs: 12,
  retryCount,
});

const skipped = (retryCount: number) => ({
  ...base,
  status: WebhookDeliveryStatus.Skipped,
  processingDurationMs: 1,
  errorMessage: 'Subscription is disabled',
  retryCount,
});

describe('webhookDeliveryRepository.recordAttempt', () => {
  let server: MongoMemoryServer;
  beforeAll(async () => {
    server = await createMongoServer();
    await mongoose.connect(server.getUri());
    await WebhookDelivery.init();
  }, MONGO_TEST_TIMEOUT_MS);
  afterAll(async () => {
    await mongoose.disconnect();
    await server.stop();
  }, MONGO_TEST_TIMEOUT_MS);
  beforeEach(async () => {
    await WebhookDelivery.deleteMany({});
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('overwrites a failed attempt with the latest one and drops the replay fields on success', async () => {
    await expect(webhookDeliveryRepository.recordAttempt(failed(0))).resolves.toBe(true);
    await expect(webhookDeliveryRepository.recordAttempt(failed(1, 'HTTP 503: Server error'))).resolves.toBe(true);
    expect(await WebhookDelivery.findOne({ deliveryId: 'del-1' }).lean()).toMatchObject({
      status: WebhookDeliveryStatus.Failed,
      retryCount: 1,
      errorMessage: 'HTTP 503: Server error',
      targetUrl: 'https://hooks.example.com/endpoint',
    });

    await expect(webhookDeliveryRepository.recordAttempt(success(2))).resolves.toBe(true);

    const rows = await WebhookDelivery.find({ deliveryId: 'del-1' }).lean();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ ...base, status: WebhookDeliveryStatus.Success, retryCount: 2 });
    expect(rows[0]).not.toHaveProperty('payload');
    expect(rows[0]).not.toHaveProperty('targetUrl');
    expect(rows[0]).not.toHaveProperty('errorMessage');
  });

  it('never downgrades a successful delivery', async () => {
    await webhookDeliveryRepository.recordAttempt(success(0));

    await expect(webhookDeliveryRepository.recordAttempt(failed(1))).resolves.toBe(false);

    expect(await WebhookDelivery.findOne({ deliveryId: 'del-1' }).lean()).toMatchObject({
      status: WebhookDeliveryStatus.Success,
      retryCount: 0,
    });
  });

  it('retains a replayable failed attempt when a later receive skips the disabled subscription', async () => {
    await webhookDeliveryRepository.recordAttempt(failed(0));

    await expect(webhookDeliveryRepository.recordAttempt(skipped(1))).resolves.toBe(false);

    const rows = await webhookDeliveryRepository.findByOrganizationPaginated('org-1', {
      status: WebhookDeliveryStatus.Failed,
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      ...base,
      status: WebhookDeliveryStatus.Failed,
      retryCount: 0,
      errorMessage: 'HTTP 500: Server error',
      payload: { action: 'opened' },
      targetUrl: 'https://hooks.example.com/endpoint',
    });

    await expect(webhookDeliveryRepository.recordAttempt(success(2))).resolves.toBe(true);
    const delivered = await webhookDeliveryRepository.findByDeliveryAndSubscription('del-1', 'sub-1');
    expect(delivered).toMatchObject({ status: WebhookDeliveryStatus.Success, retryCount: 2 });
    const stored = await WebhookDelivery.findOne({ deliveryId: 'del-1', subscriptionId: 'sub-1' }).lean();
    expect(stored).not.toHaveProperty('payload');
    expect(stored).not.toHaveProperty('targetUrl');
  });

  it('retains the failed outcome when failed and skipped writes race', async () => {
    await Promise.all([
      webhookDeliveryRepository.recordAttempt(failed(0)),
      webhookDeliveryRepository.recordAttempt(skipped(1)),
    ]);

    const rows = await WebhookDelivery.find({ deliveryId: 'del-1', subscriptionId: 'sub-1' }).lean();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: WebhookDeliveryStatus.Failed, payload: { action: 'opened' } });
  });

  it('rechecks an updatable row after losing an insert race', async () => {
    await webhookDeliveryRepository.recordAttempt(skipped(0));
    const collision = Object.assign(new Error('concurrent pair insert'), { code: 11000 });
    const update = vi.spyOn(WebhookDelivery, 'updateOne').mockRejectedValueOnce(collision);

    await expect(webhookDeliveryRepository.recordAttempt(failed(1))).resolves.toBe(true);

    expect(update).toHaveBeenLastCalledWith(
      expect.objectContaining({ deliveryId: 'del-1', subscriptionId: 'sub-1' }),
      expect.any(Object),
      { upsert: false, runValidators: true }
    );
    expect(await WebhookDelivery.findOne({ deliveryId: 'del-1' }).lean()).toMatchObject({
      status: WebhookDeliveryStatus.Failed,
      retryCount: 1,
      payload: { action: 'opened' },
    });
  });

  it('still records an initial skipped outcome and permits a subsequent failure', async () => {
    await expect(webhookDeliveryRepository.recordAttempt(skipped(0))).resolves.toBe(true);
    await expect(webhookDeliveryRepository.recordAttempt(failed(1))).resolves.toBe(true);
    expect(await WebhookDelivery.findOne({ deliveryId: 'del-1' }).lean()).toMatchObject({
      status: WebhookDeliveryStatus.Failed,
      retryCount: 1,
      payload: { action: 'opened' },
    });
  });

  it('keeps one row per subscription for the same delivery id', async () => {
    await webhookDeliveryRepository.recordAttempt(failed(0));
    await webhookDeliveryRepository.recordAttempt({ ...success(0), subscriptionId: 'sub-2' });

    expect(await WebhookDelivery.countDocuments({ deliveryId: 'del-1' })).toBe(2);
  });
});
