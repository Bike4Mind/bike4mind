import { describe, it, expect, vi, beforeEach } from 'vitest';

const { mocks, InsufficientCreditsPreflightError } = vi.hoisted(() => ({
  InsufficientCreditsPreflightError: class extends Error {},
  mocks: { assertPreflightCredits: vi.fn(), holdPreflightCredits: vi.fn() },
}));

vi.mock('@bike4mind/utils', () => ({ usdToCredits: (usd: number) => Math.ceil(usd * 100) }));
vi.mock('@server/utils/creditPreflight', () => ({
  assertPreflightCredits: (...a: unknown[]) => mocks.assertPreflightCredits(...a),
  holdPreflightCredits: (...a: unknown[]) => mocks.holdPreflightCredits(...a),
  InsufficientCreditsPreflightError,
}));

import { BadRequestError } from '@bike4mind/server-utils/utils/errors';
import {
  assertTranscriptionCredits,
  holdTranscriptionCredits,
  estimateTranscriptionCost,
  MIN_TRANSCRIPTION_USD_PER_MINUTE,
  transcriptionUsdPerMinute,
} from './transcriptionCost';

// One minute of 16-bit 16kHz mono PCM, divided by the compression factor.
const ONE_BILLED_MINUTE_BYTES = (16000 * 2 * 60) / 5;

beforeEach(() => {
  mocks.assertPreflightCredits.mockReset();
  mocks.holdPreflightCredits.mockReset();
});

describe('estimateTranscriptionCost', () => {
  it('prices by size-derived duration at the given per-minute rate', () => {
    const cost = estimateTranscriptionCost(ONE_BILLED_MINUTE_BYTES * 10, transcriptionUsdPerMinute('aws'));
    expect(cost.durationMinutes).toBeCloseTo(10);
    expect(cost.costUsd).toBeCloseTo(0.24);
    expect(cost.credits).toBe(24);
  });

  it('prices each backend at its own rate and floors at the cheapest', () => {
    expect(transcriptionUsdPerMinute('aws')).toBe(0.024);
    expect(transcriptionUsdPerMinute('openai')).toBe(0.006);
    expect(MIN_TRANSCRIPTION_USD_PER_MINUTE).toBe(0.006);
    for (const backend of ['aws', 'openai']) {
      expect(MIN_TRANSCRIPTION_USD_PER_MINUTE).toBeLessThanOrEqual(transcriptionUsdPerMinute(backend));
    }
  });
});

describe('assertTranscriptionCredits', () => {
  it('passes the estimate through to the shared pre-flight', async () => {
    mocks.assertPreflightCredits.mockResolvedValue(undefined);
    await assertTranscriptionCredits('u1', 7);
    expect(mocks.assertPreflightCredits).toHaveBeenCalledWith({
      userId: 'u1',
      estimatedCredits: 7,
      featureLabel: 'transcription',
    });
  });

  it('surfaces a refusal as the established 400', async () => {
    mocks.assertPreflightCredits.mockRejectedValue(new InsufficientCreditsPreflightError('broke'));
    await expect(assertTranscriptionCredits('u1', 7)).rejects.toBeInstanceOf(BadRequestError);
  });

  it('lets unrelated failures through untouched', async () => {
    const boom = new Error('db down');
    mocks.assertPreflightCredits.mockRejectedValue(boom);
    await expect(assertTranscriptionCredits('u1', 7)).rejects.toBe(boom);
  });
});

describe('holdTranscriptionCredits', () => {
  const user = { id: 'u1', organizationId: 'homeOrg' } as Parameters<typeof holdTranscriptionCredits>[0];
  const logger = { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() };

  it('reserves personal credits even when the caller has an organization seat', async () => {
    const hold = { ownerId: 'u1', settle: vi.fn(), release: vi.fn() };
    mocks.holdPreflightCredits.mockResolvedValue(hold);

    await expect(holdTranscriptionCredits(user, 7, logger)).resolves.toBe(hold);
    expect(mocks.holdPreflightCredits).toHaveBeenCalledWith({
      req: { user, headers: {}, logger },
      requiredCredits: 7,
      featureLabel: 'transcription',
      billingOrganizationId: null,
    });
  });

  it('puts the authenticating API key in the freeze subject without moving the payer', async () => {
    mocks.holdPreflightCredits.mockResolvedValue({ ownerId: 'u1', settle: vi.fn(), release: vi.fn() });

    await holdTranscriptionCredits(user, 7, logger, 'key-1');

    expect(mocks.holdPreflightCredits).toHaveBeenCalledWith({
      req: { user, headers: {}, logger },
      requiredCredits: 7,
      featureLabel: 'transcription',
      billingOrganizationId: null,
      spendFreezeApiKey: { keyId: 'key-1' },
    });
  });

  it('maps an insufficient-credit refusal to the established 400', async () => {
    mocks.holdPreflightCredits.mockRejectedValue(new InsufficientCreditsPreflightError('broke'));
    await expect(holdTranscriptionCredits(user, 7, logger)).rejects.toBeInstanceOf(BadRequestError);
  });

  it('preserves an infrastructure failure instead of reporting an insufficient balance', async () => {
    const failure = new Error('database unavailable');
    mocks.holdPreflightCredits.mockRejectedValue(failure);
    await expect(holdTranscriptionCredits(user, 7, logger)).rejects.toBe(failure);
  });
});
