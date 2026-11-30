// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createMocks } from 'node-mocks-http';
import type { IAdminAuditLogRepository } from '@bike4mind/common';
import type { RecordAdminActionFromRequestInput } from '@bike4mind/server-utils/utils/adminAudit';
import { adminAuditService } from '@bike4mind/services';

// Middleware stripped so the handler body runs directly (same pattern as
// pages/api/email/__tests__/verify.test.ts). The chain object doubles as the
// exported handler and dispatches on req.method.
vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: () => {
    const handlers: Record<string, (req: unknown, res: unknown) => Promise<unknown>> = {};
    const middlewares: Array<(req: unknown, res: unknown, next: () => void) => unknown> = [];
    const chain = async (req: { method: string }, res: unknown) => {
      for (const middleware of middlewares) await middleware(req, res, () => undefined);
      return handlers[req.method](req, res);
    };
    chain.use = (fn: (typeof middlewares)[number]) => {
      middlewares.push(fn);
      return chain;
    };
    chain.get = (fn: (typeof handlers)[string]) => {
      handlers.GET = fn;
      return chain;
    };
    chain.post = (fn: (typeof handlers)[string]) => {
      handlers.POST = fn;
      return chain;
    };
    return chain;
  },
}));

const mockRowsInForce = vi.fn();
const mockHistoryForModel = vi.fn();
const mockAppend = vi.fn();
const mockGenerateSeed = vi.fn();
const mockCatalogRowsInForce = vi.fn(async (): Promise<unknown[]> => []);
vi.mock('@bike4mind/database', () => ({
  modelCatalogRepository: { rowsInForce: () => mockCatalogRowsInForce() },
  modelPriceRepository: {
    rowsInForce: (...a: unknown[]) => mockRowsInForce(...a),
    historyForModel: (...a: unknown[]) => mockHistoryForModel(...a),
    append: (...a: unknown[]) => mockAppend(...a),
  },
  generateModelPriceSeed: (...a: unknown[]) => mockGenerateSeed(...a),
  SEED_NOTE: 'adapter-seed',
  withTransaction: (fn: () => Promise<unknown>) => fn(),
}));
const mockAudit = vi.hoisted(() => vi.fn(async () => null));
vi.mock('@bike4mind/server-utils/utils/adminAudit', () => ({ recordAdminActionFromRequest: mockAudit }));
const mockBumpModelListRevision = vi.hoisted(() => vi.fn(async () => 'rev-1'));
vi.mock('@bike4mind/server-utils/modelDiscovery/modelListRevision', () => ({
  bumpModelListRevision: mockBumpModelListRevision,
}));

import handler, {
  MANUAL_REPRICE_BAND_ERROR_CODE,
  MANUAL_REPRICE_MAX_FACTOR,
  MANUAL_REPRICE_MAX_PER_TOKEN_USD,
} from '../model-prices';

const TIER = { input: 4e-6, output: 16e-6 };
const VOICE_TIER = { ...TIER, audio_input: 32e-6, audio_output: 64e-6 };

/** The in-force row the magnitude band compares a submitted reprice against. */
const inForceRow = { modelId: 'gpt-x', unit: 'per_token', pricing: { '0': TIER }, note: 'invoice A' };

/** grok-4.5's real production shape: a single long-context tier. */
const grokInForce = {
  modelId: 'grok-4.5',
  unit: 'per_token',
  pricing: { '200000': { input: 2e-6, output: 6e-6 } },
  note: 'invoice B',
};

/** A tiered ladder like the four in production; dropping a rung reprices the
 * most expensive traffic sold. */
const ladderInForce = {
  modelId: 'gpt-5.6-sol',
  unit: 'per_token',
  pricing: { '272000': { input: 1.25e-6, output: 10e-6 }, '1050000': { input: 2.5e-6, output: 15e-6 } },
  note: 'invoice C',
};

interface GuardrailError {
  statusCode: number;
  message: string;
  additionalInfo?: { code?: string; confirmToken?: string };
}

function call(options: {
  method: 'GET' | 'POST';
  isAdmin?: boolean;
  adminPermissions?: string[];
  query?: object;
  body?: object;
}) {
  const { req, res } = createMocks({ method: options.method, query: options.query ?? {}, body: options.body });
  (req as unknown as { user: { isAdmin: boolean; id: string; adminPermissions?: string[] } }).user = {
    isAdmin: options.isAdmin ?? true,
    id: 'admin-1',
    ...(options.adminPermissions ? { adminPermissions: options.adminPermissions } : {}),
  };
  return { req, res, run: () => (handler as unknown as (rq: unknown, rs: unknown) => Promise<unknown>)(req, res) };
}

const post = async (body: object): Promise<GuardrailError> =>
  (await call({ method: 'POST', body })
    .run()
    .catch((e: GuardrailError) => e)) as GuardrailError;

/** Posts a draft expected to trip the guardrails and returns the rejection,
 * whose confirmToken is the waiver an operator would echo back. */
async function expectGuardrail(body: object): Promise<GuardrailError> {
  const err = await post(body);
  expect(err.statusCode).toBe(400);
  expect(err.additionalInfo?.code).toBe(MANUAL_REPRICE_BAND_ERROR_CODE);
  expect(typeof err.additionalInfo?.confirmToken).toBe('string');
  expect(mockAppend).not.toHaveBeenCalled();
  return err;
}

describe('GET /api/admin/model-prices', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGenerateSeed.mockResolvedValue([]);
  });

  it('rejects non-admin users', async () => {
    const { run } = call({ method: 'GET', isAdmin: false });
    await expect(run()).rejects.toThrow(/missing permission/i);
    expect(mockRowsInForce).not.toHaveBeenCalled();
  });

  it('returns the rows in force', async () => {
    mockRowsInForce.mockResolvedValue([{ modelId: 'gpt-x', unit: 'per_token', pricing: { '0': TIER } }]);
    const { res, run } = call({ method: 'GET' });
    await run();
    expect(res._getJSONData().rows).toHaveLength(1);
  });

  it('names the model and unit pairs a revert to seed has rates for, without their rates', async () => {
    mockRowsInForce.mockResolvedValue([]);
    mockGenerateSeed.mockResolvedValue([{ modelId: 'gpt-x', unit: 'per_token', pricing: { '0': TIER } }]);
    const { res, run } = call({ method: 'GET' });
    await run();

    expect(res._getJSONData().seeded).toEqual([{ modelId: 'gpt-x', unit: 'per_token' }]);
  });

  it('still returns the rows in force, with nothing seeded, when the seed read fails', async () => {
    mockRowsInForce.mockResolvedValue([{ modelId: 'gpt-x', unit: 'per_token', pricing: { '0': TIER } }]);
    mockGenerateSeed.mockRejectedValueOnce(new Error('adapter tables unreadable'));
    const { req, res, run } = call({ method: 'GET' });
    const warn = vi.fn();
    (req as unknown as { logger: { warn: typeof warn } }).logger = { warn };
    await run();

    expect(res._getJSONData()).toMatchObject({ rows: [{ modelId: 'gpt-x' }], seeded: [] });
    expect(warn).toHaveBeenCalledWith('[model-prices] seed read failed; no row offers Revert', {
      error: 'adapter tables unreadable',
    });
  });

  it('fails the read when the rows in force cannot be read', async () => {
    mockRowsInForce.mockRejectedValueOnce(new Error('database down'));
    const { run } = call({ method: 'GET' });

    await expect(run()).rejects.toThrow('database down');
  });

  it('returns per-model history when requested', async () => {
    mockHistoryForModel.mockResolvedValue([{ modelId: 'gpt-x', note: 'manual reprice' }]);
    const { res, run } = call({ method: 'GET', query: { history: 'gpt-x' } });
    await run();
    expect(mockHistoryForModel).toHaveBeenCalledWith('gpt-x');
    expect(res._getJSONData().history).toHaveLength(1);
  });
});

/** A discovery row for a catalog-only model, as resolveCatalogRecords reads it. */
const discoveredRow = (modelId: string, type: string) => ({
  modelId,
  schemaVersion: 2,
  source: 'discovery',
  ownedGroups: ['identity', 'limits', 'lifecycle', 'availability'],
  patch: {
    id: modelId,
    vendor: 'openai',
    backend: 'openai',
    type,
    name: modelId,
    contextWindow: 200_000,
    lifecycle: { status: 'discovered' },
    autoDisabled: true,
    autoDisabledReason: 'discovered, awaiting price',
  },
  effectiveFrom: new Date('2026-07-01T00:00:00Z'),
});

describe('POST /api/admin/model-prices first price', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockAppend.mockResolvedValue({ id: 'row1' });
    mockGenerateSeed.mockResolvedValue([]);
    mockRowsInForce.mockResolvedValue([]);
    mockCatalogRowsInForce.mockResolvedValue([]);
  });

  it('accepts a first per-token price for a discovered text model and bumps the model list revision', async () => {
    mockCatalogRowsInForce.mockResolvedValue([discoveredRow('gpt-new', 'text')]);
    const { res, run } = call({
      method: 'POST',
      body: { modelId: 'gpt-new', unit: 'per_token', pricing: { '0': TIER }, note: 'provider price page' },
    });
    await run();

    expect(mockAppend).toHaveBeenCalledTimes(1);
    expect(mockAppend.mock.calls[0][0]).toMatchObject({
      modelId: 'gpt-new',
      unit: 'per_token',
      pricing: { '0': TIER },
    });
    expect(mockBumpModelListRevision).toHaveBeenCalledTimes(1);
    expect(res._getJSONData()).toEqual({ row: { id: 'row1' } });
  });

  it('checks a first price against the per-token ceiling, since it has no baseline', async () => {
    mockCatalogRowsInForce.mockResolvedValue([discoveredRow('gpt-new', 'text')]);
    const err = await expectGuardrail({
      modelId: 'gpt-new',
      unit: 'per_token',
      pricing: { '0': { input: MANUAL_REPRICE_MAX_PER_TOKEN_USD * 2, output: 16e-6 } },
      note: 'typed per 1M into per token',
    });
    expect(err.message).toContain('has no rate in force and none in the seed');
  });

  it('refuses a first price for an image model with 422, from an adapter literal or a catalog row', async () => {
    mockCatalogRowsInForce.mockResolvedValue([discoveredRow('flux-new', 'image')]);
    for (const modelId of ['gpt-image-2', 'flux-new']) {
      const err = (await post({
        modelId,
        unit: 'per_token',
        pricing: { '0': TIER },
        note: 'image price',
      })) as GuardrailError;
      expect(err.statusCode).toBe(422);
      expect(err.message).toBe("Prices for non-text models come from this build's model tables");
    }
    expect(mockAppend).not.toHaveBeenCalled();
  });

  it('refuses a reprice of a non-text model with 422 too, though rows for it are already in force', async () => {
    mockCatalogRowsInForce.mockResolvedValue([discoveredRow('flux-new', 'image')]);
    mockRowsInForce.mockResolvedValue([
      { modelId: 'gpt-image-2', unit: 'per_image', pricing: { '0': { input: 0.04, output: 0 } }, note: 'old' },
      { modelId: 'flux-new', unit: 'per_token', pricing: { '0': TIER }, note: 'old' },
    ]);
    for (const [modelId, unit] of [
      ['gpt-image-2', 'per_image'],
      ['flux-new', 'per_token'],
    ]) {
      const err = await post({ modelId, unit, pricing: { '0': { input: 0.05, output: 0 } }, note: 'reprice' });
      expect(err.statusCode).toBe(422);
      expect(err.message).toBe("Prices for non-text models come from this build's model tables");
    }
    expect(mockAppend).not.toHaveBeenCalled();
  });

  it('still reprices a realtime voice model, whose per-token rows voice settlement bills', async () => {
    mockCatalogRowsInForce.mockResolvedValue([discoveredRow('gpt-realtime-new', 'realtime-voice')]);
    mockRowsInForce.mockResolvedValue([
      { modelId: 'gpt-realtime-new', unit: 'per_token', pricing: { '0': VOICE_TIER }, note: 'invoice V' },
    ]);
    const { run } = call({
      method: 'POST',
      body: { modelId: 'gpt-realtime-new', unit: 'per_token', pricing: { '0': VOICE_TIER }, note: 'invoice W' },
    });
    await run();

    expect(mockAppend).toHaveBeenCalledTimes(1);
    expect(mockAppend.mock.calls[0][0]).toMatchObject({ modelId: 'gpt-realtime-new', unit: 'per_token' });
  });

  it('refuses a realtime voice price without audio rates, which voice settlement would skip', async () => {
    mockCatalogRowsInForce.mockResolvedValue([discoveredRow('gpt-realtime-new', 'realtime-voice')]);
    mockRowsInForce.mockResolvedValue([
      { modelId: 'gpt-realtime-new', unit: 'per_token', pricing: { '0': VOICE_TIER }, note: 'invoice V' },
    ]);
    mockGenerateSeed.mockResolvedValue([
      { modelId: 'gpt-realtime-1.5', unit: 'per_token', pricing: { '0': VOICE_TIER } },
    ]);
    for (const modelId of ['gpt-realtime-new', 'gpt-realtime-1.5']) {
      const err = await post({ modelId, unit: 'per_token', pricing: { '0': TIER }, note: 'text rates only' });
      expect(err.statusCode).toBe(400);
      expect(err.message).toMatch(
        /realtime voice model: its lowest tier needs input, output, audio_input and audio_output/
      );
    }
    expect(mockAppend).not.toHaveBeenCalled();
  });

  it('refuses a first price for a text model in any unit but per_token', async () => {
    mockCatalogRowsInForce.mockResolvedValue([discoveredRow('gpt-new', 'text')]);
    const err = await post({ modelId: 'gpt-new', unit: 'per_image', pricing: { '0': TIER }, note: 'wrong unit' });
    expect(err.statusCode).toBe(400);
    expect(err.message).toMatch(/must be per_token/);
    expect(mockAppend).not.toHaveBeenCalled();
  });

  it('refuses every write to a delegate holding settings:manage, and still lets it read', async () => {
    const delegate = { isAdmin: false, adminPermissions: ['settings:manage', 'support:read'] };
    for (const body of [
      { modelId: 'gpt-x', unit: 'per_token', pricing: { '0': TIER }, note: 'reprice' },
      { modelId: 'gpt-x', unit: 'per_token', action: 'revert-to-seed' },
    ]) {
      const { run } = call({ method: 'POST', ...delegate, body });
      await expect(run()).rejects.toMatchObject({ statusCode: 403 });
    }
    expect(mockAppend).not.toHaveBeenCalled();

    const { res, run } = call({ method: 'GET', ...delegate });
    await run();
    expect(res._getStatusCode()).toBe(200);
  });
});

describe('POST /api/admin/model-prices', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockAppend.mockResolvedValue({ id: 'row1' });
    // gpt-x is a known (seeded) model with no prior operator rows by default.
    mockGenerateSeed.mockResolvedValue([{ modelId: 'gpt-x', unit: 'per_token', pricing: { '0': TIER } }]);
    mockRowsInForce.mockResolvedValue([]);
  });

  it('appends an operator reprice with a server-side effectiveFrom', async () => {
    const { run } = call({
      method: 'POST',
      body: { modelId: 'gpt-x', unit: 'per_token', pricing: { '0': TIER }, note: 'provider price page 2026-07' },
    });
    await run();
    expect(mockAppend).toHaveBeenCalledTimes(1);
    const row = mockAppend.mock.calls[0][0];
    expect(row).toMatchObject({ modelId: 'gpt-x', note: 'provider price page 2026-07' });
    expect(row.effectiveFrom).toBeInstanceOf(Date);
  });

  it('rejects a reprice for a model unknown to the catalog and the seed (typo protection)', async () => {
    const { run } = call({
      method: 'POST',
      body: { modelId: 'gpt-5-minl', unit: 'per_token', pricing: { '0': TIER }, note: 'typo reprice' },
    });
    await expect(run()).rejects.toThrow(/unknown model/i);
    expect(mockAppend).not.toHaveBeenCalled();
  });

  it('rejects unknown tier rate fields instead of silently stripping them (audio_* before the tier schema learns them)', async () => {
    const { run } = call({
      method: 'POST',
      body: {
        modelId: 'gpt-x',
        unit: 'per_token',
        pricing: { '0': { ...TIER, audio_inputt: 32e-6 } },
        note: 'invoice',
      },
    });
    await expect(run()).rejects.toThrow();
    expect(mockAppend).not.toHaveBeenCalled();
  });

  it('rejects an all-zero reprice as a 400-class validation error, not a 500', async () => {
    const { run } = call({
      method: 'POST',
      body: { modelId: 'gpt-x', unit: 'per_token', pricing: { '0': { input: 0, output: 0 } }, note: 'zero it out' },
    });
    await expect(run()).rejects.toMatchObject({ statusCode: 400 });
    expect(mockAppend).not.toHaveBeenCalled();
  });

  it('is idempotent: an identical resubmit returns the existing row instead of appending a duplicate', async () => {
    mockRowsInForce.mockResolvedValue([
      {
        modelId: 'gpt-x',
        unit: 'per_token',
        pricing: { '0': TIER },
        note: 'provider price page 2026-07',
        effectiveFrom: new Date(),
      },
    ]);
    const { res, run } = call({
      method: 'POST',
      body: { modelId: 'gpt-x', unit: 'per_token', pricing: { '0': TIER }, note: 'provider price page 2026-07' },
    });
    await run();
    expect(mockAppend).not.toHaveBeenCalled();
    expect(res._getJSONData().row).toMatchObject({ note: 'provider price page 2026-07' });
  });

  it('rejects a reprice without a note (the note IS the audit trail)', async () => {
    const { run } = call({
      method: 'POST',
      body: { modelId: 'gpt-x', unit: 'per_token', pricing: { '0': TIER }, note: '  ' },
    });
    await expect(run()).rejects.toThrow(/note/i);
    expect(mockAppend).not.toHaveBeenCalled();
  });

  it('rejects the reserved adapter-seed note (would masquerade as seed provenance)', async () => {
    const { run } = call({
      method: 'POST',
      body: { modelId: 'gpt-x', unit: 'per_token', pricing: { '0': TIER }, note: 'adapter-seed' },
    });
    await expect(run()).rejects.toThrow(/reserved/i);
    expect(mockAppend).not.toHaveBeenCalled();
  });

  it('rejects the reserved discovery: note prefix (a newer seed may supersede automation rows)', async () => {
    const { run } = call({
      method: 'POST',
      body: {
        modelId: 'gpt-x',
        unit: 'per_token',
        pricing: { '0': TIER },
        note: 'discovery:openrouter@2026-07-20',
      },
    });
    await expect(run()).rejects.toThrow(/reserved for discovery provenance/i);
    expect(mockAppend).not.toHaveBeenCalled();
  });

  it('revert-to-seed appends the CURRENT generator rates under the seed note (server-computed, not client-supplied)', async () => {
    mockGenerateSeed.mockResolvedValue([
      { modelId: 'gpt-x', unit: 'per_token', pricing: { '0': { input: 9e-6, output: 27e-6 } } },
    ]);
    const { run } = call({ method: 'POST', body: { modelId: 'gpt-x', unit: 'per_token', action: 'revert-to-seed' } });
    await run();
    const row = mockAppend.mock.calls[0][0];
    expect(row).toMatchObject({
      modelId: 'gpt-x',
      note: 'adapter-seed',
      pricing: { '0': { input: 9e-6, output: 27e-6 } },
    });
  });

  it('stamps the requesting admin on reprices and reverts', async () => {
    mockRowsInForce.mockResolvedValue([{ modelId: 'gpt-x', unit: 'per_token' }]);
    mockGenerateSeed.mockResolvedValue([
      { modelId: 'gpt-x', unit: 'per_token', pricing: { '0': { input: 9e-6, output: 27e-6 } } },
    ]);
    await call({
      method: 'POST',
      body: { modelId: 'gpt-x', unit: 'per_token', pricing: { '0': TIER }, note: 'invoice X' },
    }).run();
    expect(mockAppend.mock.calls[0][0].repricedBy).toBe('admin-1');

    await call({ method: 'POST', body: { modelId: 'gpt-x', unit: 'per_token', action: 'revert-to-seed' } }).run();
    expect(mockAppend.mock.calls[1][0].repricedBy).toBe('admin-1');
  });

  it('rejects a reprice beyond the magnitude band, naming the model, field, both values and the factor', async () => {
    expect(MANUAL_REPRICE_MAX_FACTOR).toBe(10);
    mockRowsInForce.mockResolvedValue([inForceRow]);
    // A $/1M figure typed into a per-token field: 1e6 off, in force immediately.
    const err = await expectGuardrail({
      modelId: 'gpt-x',
      unit: 'per_token',
      pricing: { '0': { input: 4, output: 16 } },
      note: 'unit slip',
    });
    expect(err.message).toContain('gpt-x input');
    expect(err.message).toContain('$4 -> $4000000 per 1M tokens');
    expect(err.message).toContain('1000000x move');
    expect(err.message).toContain(`${MANUAL_REPRICE_MAX_FACTOR}x manual reprice band`);
  });

  it('measures the move symmetrically: a 1e6 cut is rejected the same as a 1e6 raise', async () => {
    mockRowsInForce.mockResolvedValue([inForceRow]);
    const err = await expectGuardrail({
      modelId: 'gpt-x',
      unit: 'per_token',
      pricing: { '0': { input: 4e-12, output: 16e-6 } },
      note: 'slip',
    });
    expect(err.message).toContain('1000000x move');
  });

  it('enumerates EVERY violation in one rejection, so a confirm cannot waive one the operator never saw', async () => {
    mockRowsInForce.mockResolvedValue([grokInForce]);
    // A deliberate 30x input raise alongside a fat-fingered output ($6000000/1M).
    const err = await expectGuardrail({
      modelId: 'grok-4.5',
      unit: 'per_token',
      pricing: { '200000': { input: 6e-5, output: 6 } },
      note: 'negotiated input rate',
    });
    expect(err.message).toContain('2 changes need confirmation');
    expect(err.message).toContain('grok-4.5 input (tier 200000): $2 -> $60 per 1M tokens is a 30x move');
    expect(err.message).toContain('grok-4.5 output (tier 200000): $6 -> $6000000 per 1M tokens is a 1000000x move');
  });

  it('applies an over-band reprice when the body echoes the rejection confirmToken', async () => {
    mockRowsInForce.mockResolvedValue([inForceRow]);
    const draft = { modelId: 'gpt-x', unit: 'per_token', pricing: { '0': { input: 4, output: 16 } } };
    const err = await expectGuardrail({ ...draft, note: 'unit slip, reviewed' });

    await call({
      method: 'POST',
      body: { ...draft, note: 'unit slip, reviewed', confirm: err.additionalInfo?.confirmToken },
    }).run();
    expect(mockAppend).toHaveBeenCalledTimes(1);
    expect(mockAppend.mock.calls[0][0]).toMatchObject({ pricing: { '0': { input: 4, output: 16 } } });
  });

  it('refuses a blanket boolean confirm: a waiver has to name the values it waives', async () => {
    mockRowsInForce.mockResolvedValue([inForceRow]);
    const err = await post({
      modelId: 'gpt-x',
      unit: 'per_token',
      pricing: { '0': { input: 4, output: 16 } },
      note: 'unit slip',
      confirm: true,
    });
    expect(err.statusCode).toBe(400);
    expect(mockAppend).not.toHaveBeenCalled();
  });

  it('withdraws a waiver server-side once any rate changes, then honors the token reissued for the fix', async () => {
    mockRowsInForce.mockResolvedValue([grokInForce]);
    const rejected = await expectGuardrail({
      modelId: 'grok-4.5',
      unit: 'per_token',
      pricing: { '200000': { input: 6e-5, output: 6 } },
      note: 'negotiated input rate',
    });

    // Output typo fixed, waiver from the previous draft reused: the digest no
    // longer matches, so the 30x input move is NOT applied unseen.
    const fixed = { input: 6e-5, output: 6e-5 };
    const stale = await post({
      modelId: 'grok-4.5',
      unit: 'per_token',
      pricing: { '200000': fixed },
      note: 'negotiated input rate',
      confirm: rejected.additionalInfo?.confirmToken,
    });
    expect(stale.message).toContain('does not match this draft');
    expect(stale.additionalInfo?.confirmToken).not.toBe(rejected.additionalInfo?.confirmToken);
    expect(mockAppend).not.toHaveBeenCalled();

    await call({
      method: 'POST',
      body: {
        modelId: 'grok-4.5',
        unit: 'per_token',
        pricing: { '200000': fixed },
        note: 'negotiated input rate',
        confirm: stale.additionalInfo?.confirmToken,
      },
    }).run();
    expect(mockAppend).toHaveBeenCalledTimes(1);
    expect(mockAppend.mock.calls[0][0]).toMatchObject({ pricing: { '200000': fixed } });
  });

  it('compares a rate field the row in force lacks against the seed rather than skipping it', async () => {
    mockRowsInForce.mockResolvedValue([
      {
        modelId: 'claude-3-5-sonnet-20241022',
        unit: 'per_token',
        pricing: { '200000': { input: 3e-6, output: 15e-6 } },
      },
    ]);
    mockGenerateSeed.mockResolvedValue([
      {
        modelId: 'claude-3-5-sonnet-20241022',
        unit: 'per_token',
        pricing: { '200000': { input: 3e-6, output: 15e-6, cache_write: 3.75e-6 } },
      },
    ]);
    const err = await expectGuardrail({
      modelId: 'claude-3-5-sonnet-20241022',
      unit: 'per_token',
      // $3.75/1M typed raw into a per-token field.
      pricing: { '200000': { input: 3e-6, output: 15e-6, cache_write: 3.75 } },
      note: 'cache pricing',
    });
    expect(err.message).toContain('cache_write (tier 200000): $3.75 -> $3750000 per 1M tokens is a 1000000x move');
  });

  it('catches a rate field with no baseline in force AND none in the seed via the absolute ceiling', async () => {
    expect(MANUAL_REPRICE_MAX_PER_TOKEN_USD).toBe(1e-2);
    mockRowsInForce.mockResolvedValue([
      {
        modelId: 'claude-3-5-sonnet-20241022',
        unit: 'per_token',
        pricing: { '200000': { input: 3e-6, output: 15e-6 } },
      },
    ]);
    mockGenerateSeed.mockResolvedValue([
      {
        modelId: 'claude-3-5-sonnet-20241022',
        unit: 'per_token',
        pricing: { '200000': { input: 3e-6, output: 15e-6 } },
      },
    ]);
    const err = await expectGuardrail({
      modelId: 'claude-3-5-sonnet-20241022',
      unit: 'per_token',
      pricing: { '200000': { input: 3e-6, output: 15e-6, cache_write: 3.75 } },
      note: 'cache pricing',
    });
    expect(err.message).toContain('cache_write (tier 200000)');
    expect(err.message).toContain('$3750000 per 1M tokens has no rate in force and none in the seed');
    expect(err.message).toContain('$10000 per 1M tokens absolute ceiling');
  });

  it('catches a 1e6 slip on a model with nothing in force and nothing in the seed to compare against', async () => {
    // Known only because a row exists; that row predates the pricing map, so no
    // baseline exists anywhere and only the ceiling stands between it and $4/token.
    mockRowsInForce.mockResolvedValue([{ modelId: 'legacy-model', unit: 'per_token' }]);
    mockGenerateSeed.mockResolvedValue([]);
    const err = await expectGuardrail({
      modelId: 'legacy-model',
      unit: 'per_token',
      pricing: { '0': { input: 4, output: 16 } },
      note: 'first priced row',
    });
    expect(err.message).toContain('2 changes need confirmation');
    expect(err.message).toContain('$4000000 per 1M tokens has no rate in force and none in the seed');
    expect(err.message).toContain('$16000000 per 1M tokens has no rate in force and none in the seed');
  });

  it('needs confirmation for a brand-new tier inside an existing row, naming the tier and the ceiling breach', async () => {
    mockRowsInForce.mockResolvedValue([ladderInForce]);
    const err = await expectGuardrail({
      modelId: 'gpt-5.6-sol',
      unit: 'per_token',
      pricing: { ...ladderInForce.pricing, '1000': { input: 2, output: 6 } },
      note: 'add a short-prompt tier',
    });
    expect(err.message).toContain('gpt-5.6-sol tier ladder: adding tier 1000');
    expect(err.message).toContain('gpt-5.6-sol input (tier 1000)');
    expect(err.message).toContain('absolute ceiling');
  });

  it('needs confirmation when a tier disappears from a ladder, and applies the drop with the token', async () => {
    mockRowsInForce.mockResolvedValue([ladderInForce]);
    const draft = {
      modelId: 'gpt-5.6-sol',
      unit: 'per_token',
      pricing: { '272000': ladderInForce.pricing['272000'] },
      note: 'consolidate tiers',
    };
    const err = await expectGuardrail(draft);
    expect(err.message).toContain('gpt-5.6-sol tier ladder: dropping tier 1050000');

    await call({ method: 'POST', body: { ...draft, confirm: err.additionalInfo?.confirmToken } }).run();
    expect(mockAppend).toHaveBeenCalledTimes(1);
    expect(Object.keys(mockAppend.mock.calls[0][0].pricing)).toEqual(['272000']);
  });

  it('rejects a 0 key beside higher keys: keys are upper bounds, so it would bill the higher tier for every prompt', async () => {
    mockRowsInForce.mockResolvedValue([grokInForce]);
    const err = await post({
      modelId: 'grok-4.5',
      unit: 'per_token',
      pricing: { '0': { input: 2e-6, output: 6e-6 }, '272000': { input: 4e-6, output: 12e-6 } },
      note: 'lower-bound entry',
    });
    expect(err.statusCode).toBe(400);
    expect(err.message).toContain('keyed 0 beside higher tiers');
    expect(mockAppend).not.toHaveBeenCalled();
  });

  it('saves the corrected ladder over a lower-bound row without a ladder or band confirm', async () => {
    mockRowsInForce.mockResolvedValue([
      {
        modelId: 'gpt-5.6-sol',
        unit: 'per_token',
        pricing: { '0': { input: 1.25e-6, output: 10e-6 }, '272000': { input: 2.5e-6, output: 15e-6 } },
        note: 'legacy',
      },
    ]);
    const pricing = {
      '272000': { input: 1.25e-6, output: 10e-6 },
      '1050000': { input: 2.5e-6, output: 15e-6 },
    };
    await call({
      method: 'POST',
      body: { modelId: 'gpt-5.6-sol', unit: 'per_token', pricing, note: 'corrected ranges' },
    }).run();
    expect(mockAppend).toHaveBeenCalledTimes(1);
    expect(mockAppend.mock.calls[0][0].pricing).toEqual(pricing);
  });

  it('bands a corrected ladder against the lower-bound row by position when there is no seed', async () => {
    mockRowsInForce.mockResolvedValue([
      {
        modelId: 'gpt-5.6-sol',
        unit: 'per_token',
        pricing: { '0': { input: 1.25e-6, output: 10e-6 }, '272000': { input: 2.5e-6, output: 15e-6 } },
        note: 'legacy',
      },
    ]);
    const err = await expectGuardrail({
      modelId: 'gpt-5.6-sol',
      unit: 'per_token',
      pricing: {
        '272000': { input: 1.25e-4, output: 10e-6 },
        '1050000': { input: 2.5e-6, output: 15e-6 },
      },
      note: 'fat finger',
    });
    expect(err.message).toContain('gpt-5.6-sol input (tier 272000)');
    expect(err.message).not.toContain('tier ladder');
  });

  it('rejects a leading-zero tier key: one threshold must have exactly one spelling in the map', async () => {
    mockRowsInForce.mockResolvedValue([grokInForce]);
    const err = await post({
      modelId: 'grok-4.5',
      unit: 'per_token',
      pricing: { '0200000': { input: 2e-6, output: 6e-6 } },
      note: 'respelled tier',
    });
    expect(err.statusCode).toBe(400);
    expect(err.message).toContain('leading zero');
    expect(err.additionalInfo?.code).toBeUndefined();
    expect(mockAppend).not.toHaveBeenCalled();
  });

  it('matches tiers numerically, so a legacy leading-zero key in force still supplies the baseline', async () => {
    mockRowsInForce.mockResolvedValue([
      { modelId: 'grok-4.5', unit: 'per_token', pricing: { '0200000': { input: 2e-6, output: 6e-6 } }, note: 'legacy' },
    ]);
    const err = await expectGuardrail({
      modelId: 'grok-4.5',
      unit: 'per_token',
      pricing: { '200000': { input: 2, output: 6e-6 } },
      note: 'unit slip',
    });
    expect(err.message).toContain('$2 -> $2000000 per 1M tokens is a 1000000x move');
    // The respelled key is the same tier, so the ladder is unchanged.
    expect(err.message).not.toContain('tier ladder');
  });

  it('leaves a within-band reprice alone (a 5x move needs no confirm)', async () => {
    mockRowsInForce.mockResolvedValue([inForceRow]);
    const { run } = call({
      method: 'POST',
      body: {
        modelId: 'gpt-x',
        unit: 'per_token',
        pricing: { '0': { input: 2e-5, output: 8e-5 } },
        note: 'provider raised prices',
      },
    });
    await run();
    expect(mockAppend).toHaveBeenCalledTimes(1);
  });

  it('round-trips a tier ladder through an ordinary within-band edit', async () => {
    mockRowsInForce.mockResolvedValue([ladderInForce]);
    const pricing = {
      '272000': { input: 1.25e-6, output: 12e-6 },
      '1050000': { input: 2.5e-6, output: 18e-6 },
    };
    await call({
      method: 'POST',
      body: { modelId: 'gpt-5.6-sol', unit: 'per_token', pricing, note: 'provider price page' },
    }).run();
    expect(mockAppend).toHaveBeenCalledTimes(1);
    expect(mockAppend.mock.calls[0][0].pricing).toEqual(pricing);
  });

  it('still requires confirmation for a large-but-real move, and applies it with the token', async () => {
    mockRowsInForce.mockResolvedValue([
      { modelId: 'gpt-x', unit: 'per_token', pricing: { '0': { input: 3e-6, output: 16e-6 } }, note: 'invoice A' },
    ]);
    const draft = {
      modelId: 'gpt-x',
      unit: 'per_token',
      // $3/1M -> $60/1M: real, but 20x, so it is shown before it settles calls.
      pricing: { '0': { input: 6e-5, output: 16e-6 } },
      note: 'provider raised the input rate',
    };
    const err = await expectGuardrail(draft);
    expect(err.message).toContain('$3 -> $60 per 1M tokens is a 20x move');
    expect(err.message).not.toContain('absolute ceiling');

    await call({ method: 'POST', body: { ...draft, confirm: err.additionalInfo?.confirmToken } }).run();
    expect(mockAppend).toHaveBeenCalledTimes(1);
    expect(mockAppend.mock.calls[0][0]).toMatchObject({ pricing: { '0': { input: 6e-5, output: 16e-6 } } });
  });

  it('honors the seed baseline when nothing is in force: a first-ever row is not a free pass', async () => {
    mockRowsInForce.mockResolvedValue([]);
    const err = await expectGuardrail({
      modelId: 'gpt-x',
      unit: 'per_token',
      pricing: { '0': { input: 4, output: 16 } },
      note: 'first row',
    });
    expect(err.message).toContain('gpt-x input (tier 0): $4 -> $4000000 per 1M tokens is a 1000000x move');
    expect(err.message).toContain('gpt-x output (tier 0): $16 -> $16000000 per 1M tokens is a 1000000x move');
  });

  it('rejects revert for a model the seed does not manage', async () => {
    mockGenerateSeed.mockResolvedValue([]);
    const { run } = call({
      method: 'POST',
      body: { modelId: 'ghost-model', unit: 'per_token', action: 'revert-to-seed' },
    });
    await expect(run()).rejects.toThrow(/not seed-managed/);
    expect(mockAppend).not.toHaveBeenCalled();
  });
});

describe('POST /api/admin/model-prices admin audit', () => {
  const REPRICE_BODY = { modelId: 'gpt-x', unit: 'per_token', pricing: { '0': TIER }, note: 'invoice A' };

  beforeEach(() => {
    vi.clearAllMocks();
    mockAudit.mockResolvedValue(null);
    mockAppend.mockResolvedValue({ id: 'row1' });
    mockGenerateSeed.mockResolvedValue([{ modelId: 'gpt-x', unit: 'per_token', pricing: { '0': TIER } }]);
    mockRowsInForce.mockResolvedValue([]);
  });

  it('records a strict reprice with before/after pricing after the append', async () => {
    const newPricing = { '0': { input: 5e-6, output: 20e-6 } };
    mockRowsInForce.mockResolvedValue([inForceRow]);
    const { req, run } = call({ method: 'POST', body: { ...REPRICE_BODY, pricing: newPricing } });
    await run();

    expect(mockAudit).toHaveBeenCalledTimes(1);
    expect(mockAudit.mock.calls[0][0]).toBe(req);
    expect(mockAudit.mock.calls[0][1]).toMatchObject({
      action: 'settings.model_price.repriced',
      target: { kind: 'settings', id: 'gpt-x:per_token' },
      changes: [{ field: 'pricing', before: inForceRow.pricing, after: newPricing }],
    });
    expect(mockAppend.mock.invocationCallOrder[0]).toBeLessThan(mockAudit.mock.invocationCallOrder[0]);
  });

  it('records a revert-to-seed as a reprice', async () => {
    mockRowsInForce.mockResolvedValue([inForceRow]);
    await call({ method: 'POST', body: { modelId: 'gpt-x', unit: 'per_token', action: 'revert-to-seed' } }).run();

    expect(mockAudit).toHaveBeenCalledTimes(1);
    expect(mockAudit.mock.calls[0][1]).toMatchObject({
      action: 'settings.model_price.repriced',
      target: { kind: 'settings', id: 'gpt-x:per_token' },
      changes: [{ before: inForceRow.pricing, after: { '0': TIER } }],
      details: { revertToSeed: true },
    });
  });

  it('does not append or audit a revert-to-seed when the row in force already is the seed', async () => {
    const seedRow = { modelId: 'gpt-x', unit: 'per_token', pricing: { '0': TIER }, note: 'adapter-seed' };
    mockRowsInForce.mockResolvedValue([seedRow]);
    const { res, run } = call({
      method: 'POST',
      body: { modelId: 'gpt-x', unit: 'per_token', action: 'revert-to-seed' },
    });
    await run();

    expect(mockAppend).not.toHaveBeenCalled();
    expect(mockAudit).not.toHaveBeenCalled();
    expect(res._getJSONData().row).toMatchObject(seedRow);
  });

  it.each(
    (['per_token', 'per_image', 'per_minute'] as const).flatMap(unit =>
      (['reprice', 'revert-to-seed'] as const).flatMap(action =>
        ['gpt-x', 'vendor/secret-model'].map(modelId => ({ unit, action, modelId }))
      )
    )
  )(
    'preserves stored pricing through audit redaction for $modelId $unit $action',
    async ({ unit, action, modelId }) => {
      const before = { '0': TIER };
      const after = { '0': { input: 5e-6, output: 20e-6 } };
      const appendAudit = vi.fn<IAdminAuditLogRepository['append']>();
      mockRowsInForce.mockResolvedValue([{ modelId, unit, pricing: before, note: 'invoice A' }]);
      mockGenerateSeed.mockResolvedValue([{ modelId, unit, pricing: after }]);
      mockAudit.mockImplementationOnce(async (_request: unknown, input: RecordAdminActionFromRequestInput) => {
        await adminAuditService.recordAdminAction(
          {
            ...input,
            actor: { kind: 'user', scope: 'platform', userId: 'admin-1', name: 'Admin', wasAdmin: true },
            context: { source: 'admin_ui' },
          },
          { db: { adminAuditLog: { append: appendAudit } } }
        );
        return null;
      });

      await call({
        method: 'POST',
        body:
          action === 'reprice' ? { modelId, unit, pricing: after, note: 'updated price' } : { modelId, unit, action },
      }).run();

      expect(appendAudit).toHaveBeenCalledOnce();
      expect(appendAudit.mock.calls[0][0]).toMatchObject({
        action: 'settings.model_price.repriced',
        target: { kind: 'settings', id: `${modelId}:${unit}` },
        changes: [{ field: 'pricing', before, after }],
        details: { modelId, unit, revertToSeed: action === 'revert-to-seed' },
      });
    }
  );

  it('does not audit an idempotent resubmit that appended nothing', async () => {
    mockRowsInForce.mockResolvedValue([inForceRow]);
    await call({ method: 'POST', body: { ...REPRICE_BODY, note: 'invoice A' } }).run();

    expect(mockAppend).not.toHaveBeenCalled();
    expect(mockAudit).not.toHaveBeenCalled();
  });

  it('does not report success when the audit write rejects', async () => {
    mockAudit.mockRejectedValue(new Error('audit down'));
    const { res, run } = call({ method: 'POST', body: REPRICE_BODY });

    await expect(run()).rejects.toThrow('audit down');
    expect(res._isEndCalled()).toBe(false);
  });

  it('does not report a revert-to-seed as done when the audit write rejects', async () => {
    mockAudit.mockRejectedValue(new Error('audit down'));
    const { res, run } = call({
      method: 'POST',
      body: { modelId: 'gpt-x', unit: 'per_token', action: 'revert-to-seed' },
    });

    await expect(run()).rejects.toThrow('audit down');
    expect(res._isEndCalled()).toBe(false);
  });
});

describe('POST /api/admin/model-prices model-list refresh', () => {
  const REPRICE_BODY = { modelId: 'gpt-x', unit: 'per_token', pricing: { '0': TIER }, note: 'invoice A' };

  beforeEach(() => {
    vi.clearAllMocks();
    mockAudit.mockResolvedValue(null);
    mockAppend.mockResolvedValue({ id: 'row1' });
    mockGenerateSeed.mockResolvedValue([{ modelId: 'gpt-x', unit: 'per_token', pricing: { '0': TIER } }]);
    mockRowsInForce.mockResolvedValue([inForceRow]);
  });

  it('refreshes model lists once after a reprice lands', async () => {
    await call({ method: 'POST', body: { ...REPRICE_BODY, pricing: { '0': { input: 5e-6, output: 20e-6 } } } }).run();

    expect(mockBumpModelListRevision).toHaveBeenCalledTimes(1);
    expect(mockAppend.mock.invocationCallOrder[0]).toBeLessThan(mockBumpModelListRevision.mock.invocationCallOrder[0]);
  });

  it('refreshes model lists after a revert-to-seed that appended', async () => {
    await call({ method: 'POST', body: { modelId: 'gpt-x', unit: 'per_token', action: 'revert-to-seed' } }).run();

    expect(mockBumpModelListRevision).toHaveBeenCalledTimes(1);
  });

  it('leaves model lists alone when nothing was appended', async () => {
    await call({ method: 'POST', body: REPRICE_BODY }).run();
    mockRowsInForce.mockResolvedValue([
      { modelId: 'gpt-x', unit: 'per_token', pricing: { '0': TIER }, note: 'adapter-seed' },
    ]);
    await call({ method: 'POST', body: { modelId: 'gpt-x', unit: 'per_token', action: 'revert-to-seed' } }).run();

    expect(mockAppend).not.toHaveBeenCalled();
    expect(mockBumpModelListRevision).not.toHaveBeenCalled();
  });

  it('still returns the saved row when the refresh fails', async () => {
    mockBumpModelListRevision.mockRejectedValueOnce(new Error('cache unreachable'));
    const { req, res, run } = call({
      method: 'POST',
      body: { ...REPRICE_BODY, pricing: { '0': { input: 5e-6, output: 20e-6 } } },
    });
    const warn = vi.fn();
    (req as unknown as { logger: { warn: typeof warn } }).logger = { warn };
    await run();

    expect(res._getJSONData().row).toEqual({ id: 'row1' });
    expect(warn).toHaveBeenCalledWith('[model-prices] model-list refresh failed', { error: 'cache unreachable' });
  });
});
