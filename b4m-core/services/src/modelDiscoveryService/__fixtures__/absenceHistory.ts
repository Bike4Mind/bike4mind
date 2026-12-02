import { ModelBackend, type FieldGroup, type ICatalogContributor, type ModelRecord } from '@bike4mind/common';
import omit from 'lodash/omit.js';
import { testRecord, type FakeCatalogRepository } from './fakes';

/**
 * A Bedrock profile id the absence protocol deprecated after one bad listing: an aggregator
 * enrichment, the graduation, a repair row that ceded lifecycle, and a later aggregator row that
 * restated the graduation's deprecation.
 */
export const PROFILE_ID = 'global.anthropic.claude-sonnet-4-6';
export const FOUNDATION_ID = 'anthropic.claude-sonnet-4-6';
export const GRADUATED = { status: 'deprecated', deprecationDate: '2026-08-03' } as const;

export const ENRICHED_GROUPS: FieldGroup[] = ['limits', 'reasoning', 'modalities', 'caching'];

export const at = (iso: string): Date => new Date(`${iso}T06:00:00.000Z`);

export const profileRecord = (overrides: Partial<ModelRecord> = {}): ModelRecord =>
  testRecord({
    id: PROFILE_ID,
    vendor: 'anthropic',
    backend: ModelBackend.Bedrock,
    name: 'Claude Sonnet 4.6 (global)',
    contextWindow: 200_000,
    adapterFamily: 'bedrock-anthropic',
    dispatchProfile: { maxTokensParam: 'max_tokens', toolTransport: 'native' },
    lifecycle: { status: 'active' },
    ...overrides,
  });

/** The record the aggregator rows carry, with the lifecycle they inherited. */
export const enrichedRecord = (lifecycle: ModelRecord['lifecycle'] | null = { status: 'active' }): ModelRecord => {
  const record = profileRecord({
    contextWindow: 1_000_000,
    maxOutputTokens: 64_000,
    reasoning: { supported: true, style: 'anthropic-adaptive' },
    supportsVision: true,
    supportsTools: true,
    promptCaching: { supported: true },
  });
  return lifecycle === null ? (omit(record, 'lifecycle') as ModelRecord) : { ...record, lifecycle };
};

const credits = (groups: FieldGroup[], lifecycleSource?: string): ICatalogContributor[] => [
  ...groups.map(group => ({ group, source: 'models.dev' })),
  ...(lifecycleSource ? [{ group: 'lifecycle' as const, source: lifecycleSource }] : []),
];

export async function appendSeedRow(
  catalog: FakeCatalogRepository,
  lifecycle: ModelRecord['lifecycle'] = { status: 'active' },
  effectiveFrom = at('2026-07-01')
): Promise<void> {
  await catalog.append({
    modelId: PROFILE_ID,
    source: 'seed',
    patch: profileRecord({ lifecycle }),
    ownedGroups: ['identity', 'limits', 'dispatch', 'lifecycle'],
    effectiveFrom,
  });
}

/**
 * The lifecycle credits each writer put on the graduation and on the row restating it: this one credits
 * both to absence, and the writer before it credited the graduation to discovery and the restatement
 * to a feed, which reads the same as that feed's own sunset.
 */
const CREDITS = {
  current: { graduation: 'absence', restatement: 'absence' },
  legacy: { graduation: 'discovery', restatement: 'litellm' },
} as const;

/** Seed active, enrichment, graduation, repair, then the aggregator row restating the deprecation. */
export async function appendAbsenceHistory(
  catalog: FakeCatalogRepository,
  writer: keyof typeof CREDITS = 'current'
): Promise<void> {
  const { graduation, restatement } = CREDITS[writer];
  await appendSeedRow(catalog);
  await catalog.append({
    modelId: PROFILE_ID,
    source: 'discovery',
    patch: enrichedRecord(),
    ownedGroups: ENRICHED_GROUPS,
    effectiveFrom: at('2026-07-20'),
    contributors: credits(ENRICHED_GROUPS),
    note: 'discovery:models.dev+litellm@2026-07-20T06:00:00.000Z',
  });
  await catalog.append({
    modelId: PROFILE_ID,
    source: 'discovery',
    patch: enrichedRecord(GRADUATED),
    ownedGroups: [...ENRICHED_GROUPS, 'lifecycle'],
    effectiveFrom: at('2026-08-03'),
    contributors: credits(ENRICHED_GROUPS, graduation),
    note: 'discovery:absence@2026-08-03T06:00:00.000Z',
  });
  await catalog.append({
    modelId: PROFILE_ID,
    source: 'discovery',
    patch: enrichedRecord(null),
    ownedGroups: ENRICHED_GROUPS,
    effectiveFrom: at('2026-08-20'),
    contributors: credits(ENRICHED_GROUPS),
    note: 'discovery:absence-repair@2026-08-20T06:00:00.000Z',
  });
  await catalog.append({
    modelId: PROFILE_ID,
    source: 'discovery',
    patch: enrichedRecord(GRADUATED),
    ownedGroups: [...ENRICHED_GROUPS, 'lifecycle'],
    effectiveFrom: at('2026-09-01'),
    contributors: credits(ENRICHED_GROUPS, restatement),
    note: 'discovery:models.dev+litellm@2026-09-01T06:00:00.000Z',
  });
}
