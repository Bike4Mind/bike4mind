import { describe, expect, it } from 'vitest';
import {
  shouldExcludeCheapLaneSpend,
  cheapLaneModelIds,
  cheapLaneModelStatuses,
  decideCheapLane,
  maxOutputUsdPer1MWithin,
  readCheapLaneSettings,
  type CheapLaneCatalogEntry,
  type CheapLaneSettings,
  type CheapLaneTurn,
} from './cheapLane';

// Fixture catalog: ids and prices are made up, so no production model id is under test.
const perToken = (usdPer1M: number) => usdPer1M / 1_000_000;
const textModel = (id: string, tiers: Record<number, number>): CheapLaneCatalogEntry => ({
  id,
  type: 'text',
  pricing: Object.fromEntries(
    Object.entries(tiers).map(([threshold, out]) => [
      Number(threshold),
      { input: perToken(out / 5), output: perToken(out) },
    ])
  ),
});

const CHEAP = textModel('fixture-cheap', { 100_000: 0.5, 1_000_000: 2.5 });
const MID = textModel('fixture-mid', { 1_000_000: 2.5 });
const EXPENSIVE = textModel('fixture-expensive', { 200_000: 40 });
// Cheap below 50k prompt tokens, expensive from 50k up to the cap.
const STEPPED = textModel('fixture-stepped', { 50_000: 0.5, 1_000_000: 10 });
const UNLISTED_CHEAP = textModel('fixture-unlisted', { 1_000_000: 0.2 });
const MEDIA: CheapLaneCatalogEntry = { id: 'fixture-voice', type: 'image', pricing: {} };
const CATALOG = [CHEAP, MID, EXPENSIVE, STEPPED, UNLISTED_CHEAP, MEDIA];

const settings = (overrides: Partial<CheapLaneSettings> = {}): CheapLaneSettings => ({
  enabled: true,
  webOnly: true,
  listedModels: [CHEAP.id, MID.id, EXPENSIVE.id, STEPPED.id, MEDIA.id, 'fixture-missing'],
  maxOutputUsdPer1M: 3,
  maxPromptTokens: 100_000,
  dailySpendCapCredits: 1_000,
  requestsPerMinute: 10,
  ...overrides,
});

describe('cheapLaneModelStatuses', () => {
  it('puts only listed text models at or under the ceiling in the lane, with a reason for each one left out', () => {
    expect(cheapLaneModelStatuses(settings(), CATALOG)).toEqual([
      { id: CHEAP.id, inLane: true, outputUsdPer1M: 0.5 },
      { id: MID.id, inLane: true, outputUsdPer1M: 2.5 },
      { id: EXPENSIVE.id, inLane: false, reason: 'over_price_ceiling', outputUsdPer1M: 40 },
      { id: STEPPED.id, inLane: false, reason: 'over_price_ceiling', outputUsdPer1M: 10 },
      { id: MEDIA.id, inLane: false, reason: 'not_text', outputUsdPer1M: null },
      { id: 'fixture-missing', inLane: false, reason: 'not_in_catalog', outputUsdPer1M: null },
    ]);
  });

  it('never puts a listed media model in the lane, even with the guardrail off', () => {
    const statuses = cheapLaneModelStatuses(settings({ maxOutputUsdPer1M: 0 }), CATALOG);
    expect(statuses.find(status => status.id === MEDIA.id)).toMatchObject({ inLane: false, reason: 'not_text' });
  });

  it('leaves out a cheap model the admin did not list', () => {
    expect(cheapLaneModelIds(cheapLaneModelStatuses(settings(), CATALOG))).not.toContain(UNLISTED_CHEAP.id);
  });

  it('checks the price at the tier that covers the prompt limit, so a step below the limit counts', () => {
    // At a 40k limit the stepped model never leaves its cheap tier; at 100k it reaches the expensive one.
    expect(cheapLaneModelIds(cheapLaneModelStatuses(settings({ maxPromptTokens: 40_000 }), CATALOG))).toContain(
      STEPPED.id
    );
    expect(cheapLaneModelIds(cheapLaneModelStatuses(settings({ maxPromptTokens: 100_000 }), CATALOG))).not.toContain(
      STEPPED.id
    );
  });

  it('keeps an expensive listed model in the lane only when the guardrail is off', () => {
    expect(cheapLaneModelIds(cheapLaneModelStatuses(settings({ maxOutputUsdPer1M: 0 }), CATALOG))).toEqual([
      CHEAP.id,
      MID.id,
      EXPENSIVE.id,
      STEPPED.id,
    ]);
  });

  it('keeps an unpriced listed text model out while the guardrail is on', () => {
    const unpriced: CheapLaneCatalogEntry = { id: 'fixture-unpriced', type: 'text', pricing: {} };
    expect(cheapLaneModelStatuses(settings({ listedModels: [unpriced.id] }), [unpriced])).toEqual([
      { id: unpriced.id, inLane: false, reason: 'unpriced', outputUsdPer1M: null },
    ]);
  });

  it('lists a repeated id once', () => {
    expect(cheapLaneModelStatuses(settings({ listedModels: [CHEAP.id, CHEAP.id] }), CATALOG)).toHaveLength(1);
  });
});

describe('maxOutputUsdPer1MWithin', () => {
  it('takes the highest output price across every tier up to the covering one', () => {
    expect(maxOutputUsdPer1MWithin(CHEAP, 100_000)).toBe(0.5);
    expect(maxOutputUsdPer1MWithin(CHEAP, 100_001)).toBe(2.5);
    expect(maxOutputUsdPer1MWithin(STEPPED, 0)).toBe(10);
  });
});

describe('readCheapLaneSettings', () => {
  it('reads only explicitly listed ids, so the media gate scope does not widen the lane', () => {
    const values: Record<string, unknown> = {
      cheapLaneEnabled: true,
      cheapLaneDailySpendCapCredits: 1_000,
      freeTierAllowedModels: [CHEAP.id],
      // The gate scope opens every text model to free accounts; the lane does not read it.
      freeTierModelGateScope: 'media',
    };
    const read = readCheapLaneSettings(key => values[key]);
    expect(read).toMatchObject({ enabled: true, dailySpendCapCredits: 1_000 });
    expect(read.listedModels).toEqual([CHEAP.id]);
    expect(cheapLaneModelIds(cheapLaneModelStatuses({ ...read, maxOutputUsdPer1M: 3 }, CATALOG))).toEqual([CHEAP.id]);
  });

  it.each([undefined, 0, -1, 0.5, Infinity])('keeps the lane inactive with a ceiling of %s', ceiling => {
    const values: Record<string, unknown> = { cheapLaneEnabled: true, cheapLaneDailySpendCapCredits: ceiling };
    expect(readCheapLaneSettings(key => values[key])).toMatchObject({ enabled: false, dailySpendCapCredits: 0 });
  });

  it('defaults to off, web only, and no limits when nothing is set', () => {
    expect(readCheapLaneSettings(() => undefined)).toMatchObject({
      enabled: false,
      webOnly: true,
      listedModels: [],
      dailySpendCapCredits: 0,
    });
  });
});

describe('decideCheapLane', () => {
  const turn = (model: string | undefined, webSession = true): CheapLaneTurn => ({
    model,
    webSession,
    laneModels: [CHEAP.id],
  });

  it.each([
    ['the switch is off', { enabled: false, webOnly: true }, turn(CHEAP.id), 'off'],
    ['no model is named', { enabled: true, webOnly: true }, turn(undefined), 'off'],
    ['the model is in the lane on the web', { enabled: true, webOnly: true }, turn(CHEAP.id), 'lane'],
    ['the model is outside the lane', { enabled: true, webOnly: true }, turn(EXPENSIVE.id), 'frontier'],
    [
      'an API key asks for a lane model under Web Only',
      { enabled: true, webOnly: true },
      turn(CHEAP.id, false),
      'notWeb',
    ],
    [
      'an API key asks for a model outside the lane under Web Only',
      { enabled: true, webOnly: true },
      turn(EXPENSIVE.id, false),
      'notWeb',
    ],
    [
      'an API key asks for a lane model without Web Only',
      { enabled: true, webOnly: false },
      turn(CHEAP.id, false),
      'lane',
    ],
  ] as const)('%s', (_name, laneSettings, request, expected) => {
    expect(decideCheapLane(laneSettings, request)).toBe(expected);
  });

  it('treats a request with no turn as before the lane existed', () => {
    expect(decideCheapLane({ enabled: true, webOnly: true }, undefined)).toBe('off');
  });

  it('leaves lane spend out of a frontier turn only', () => {
    expect(shouldExcludeCheapLaneSpend('frontier', turn(EXPENSIVE.id))).toBe(true);
    expect(shouldExcludeCheapLaneSpend('frontier', { ...turn(EXPENSIVE.id), laneModels: [] })).toBe(false);
    expect(shouldExcludeCheapLaneSpend('notWeb', turn(CHEAP.id, false))).toBe(false);
    expect(shouldExcludeCheapLaneSpend('lane', turn(CHEAP.id))).toBe(false);
    expect(shouldExcludeCheapLaneSpend('off', turn(CHEAP.id))).toBe(false);
  });
});
