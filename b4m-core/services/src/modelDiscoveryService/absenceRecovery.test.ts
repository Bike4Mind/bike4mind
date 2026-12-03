import {
  ModelBackend,
  toModelInfo,
  type ICatalogContributor,
  type IModelCatalogRow,
  type ModelRecord,
  type RenderableModelRecord,
} from '@bike4mind/common';
import { mergeCatalogWithDrops, resolveCatalogRecords } from '@bike4mind/llm-adapters';
import { describe, expect, it, vi } from 'vitest';
import {
  ENRICHED_GROUPS,
  FOUNDATION_ID,
  GRADUATED,
  PROFILE_ID,
  appendAbsenceHistory,
  appendSeedRow,
  at,
  enrichedRecord,
  profileRecord,
} from './__fixtures__/absenceHistory';
import { FakeCatalogRepository, testRecord } from './__fixtures__/fakes';
import { findAbsenceRecoveries, planAbsenceRecovery, sunsetsReported } from './absenceRecovery';
import { planLifecycleSignals } from './lifecyclePlan';
import type { DiscoveryLogger, SourceContribution } from './types';

const NOW = new Date('2026-12-01T10:00:00Z');
const READ_CTX = { apiKeys: null, isSelfHost: false, bedrockReachable: true };
const silent: DiscoveryLogger = { info: () => {}, warn: () => {}, error: () => {} };
const NO_SUNSETS: ReadonlySet<string> = new Set();
const RECOVERY_NOTE = 'discovery:absence-recovery@2026-09-10T06:00:00.000Z';

const inForce = async (catalog: FakeCatalogRepository) => (await catalog.rowsInForceWithRejects(NOW)).rows;
const discoveryRowOf = (rows: IModelCatalogRow[]) =>
  rows.find(row => row.modelId === PROFILE_ID && row.source === 'discovery') as IModelCatalogRow;
const recover = async (catalog: FakeCatalogRepository, seedLifecycle?: unknown) =>
  planAbsenceRecovery(discoveryRowOf(await inForce(catalog)), await catalog.historyForModel(PROFILE_ID), seedLifecycle);

/** What /api/models serves for the seeded profile id: the adapter literal overlaid with the rows. */
const served = (rows: IModelCatalogRow[]) =>
  mergeCatalogWithDrops([toModelInfo(profileRecord() as RenderableModelRecord)], rows, READ_CTX).models[0];
const resolvedLifecycle = (rows: IModelCatalogRow[]) => resolveCatalogRecords(rows).get(PROFILE_ID)?.record.lifecycle;

/** The discovery row in force swapped for the recovery's, which is what the run appends. */
const withRecovery = (rows: IModelCatalogRow[], row: IModelCatalogRow) =>
  rows.map(existing => (existing.modelId === row.modelId && existing.source === 'discovery' ? row : existing));

/** A discovery row for the profile that claims `lifecycle`, credited to `source`. */
const lifecycleRow = (
  catalog: FakeCatalogRepository,
  day: string,
  lifecycle: ModelRecord['lifecycle'],
  source: string,
  note?: string
) =>
  catalog.append({
    modelId: PROFILE_ID,
    source: 'discovery',
    patch: enrichedRecord(lifecycle),
    ownedGroups: [...ENRICHED_GROUPS, 'lifecycle'],
    effectiveFrom: at(day),
    contributors: [
      ...ENRICHED_GROUPS.map((group): ICatalogContributor => ({ group, source: 'models.dev' })),
      { group: 'lifecycle', source },
    ],
    note,
  });

describe('planAbsenceRecovery', () => {
  it('cedes lifecycle to the seed for the graduation-repair-restatement sequence', async () => {
    const catalog = new FakeCatalogRepository();
    await appendAbsenceHistory(catalog);
    const rows = await inForce(catalog);

    // Before: the restated deprecation is in force and the read path hides the model from its date.
    expect(resolvedLifecycle(rows)).toMatchObject(GRADUATED);
    expect(served(rows).deprecationDate).toBe(GRADUATED.deprecationDate);

    const recovery = await recover(catalog, { status: 'active' });

    expect(recovery?.graduatedAt).toEqual(at('2026-08-03'));
    // The enrichment before the graduation claimed no lifecycle, so neither does the recovery.
    expect(recovery?.row.ownedGroups).toEqual(ENRICHED_GROUPS);
    expect(recovery?.row.patch).not.toHaveProperty('lifecycle');
    expect(recovery?.row.contributors?.some(credit => credit.group === 'lifecycle')).toBe(false);
    // The enrichment the restating row carried is kept.
    expect(recovery?.row.patch.contextWindow).toBe(1_000_000);

    const after = withRecovery(rows, recovery!.row);
    expect(resolvedLifecycle(after)).toEqual({ status: 'active' });
    expect(served(after).deprecationDate).toBeUndefined();
  });

  it('keeps a restatement the previous writer credited to a feed deprecated', async () => {
    const catalog = new FakeCatalogRepository();
    await appendAbsenceHistory(catalog, 'legacy');

    expect(await recover(catalog, { status: 'active' })).toBeNull();
  });

  it('restores the lifecycle claim the row before the graduation made, with its credit', async () => {
    const catalog = new FakeCatalogRepository();
    await lifecycleRow(catalog, '2026-07-20', { status: 'active', deprecationDate: '2027-06-01' }, 'litellm');
    await lifecycleRow(catalog, '2026-08-03', GRADUATED, 'absence', 'discovery:absence@2026-08-03T06:00:00.000Z');

    const recovery = await recover(catalog);

    expect(recovery?.row.patch.lifecycle).toEqual({ status: 'active', deprecationDate: '2027-06-01' });
    expect(recovery?.row.ownedGroups).toEqual([...ENRICHED_GROUPS, 'lifecycle']);
    expect(recovery?.row.contributors).toContainEqual({ group: 'lifecycle', source: 'litellm' });
  });

  it('restates the seed lifecycle when ceding would leave the row owning nothing', async () => {
    const catalog = new FakeCatalogRepository();
    await appendSeedRow(catalog);
    await catalog.append({
      modelId: PROFILE_ID,
      source: 'discovery',
      patch: profileRecord({ lifecycle: GRADUATED }),
      ownedGroups: ['lifecycle'],
      effectiveFrom: at('2026-08-03'),
      contributors: [{ group: 'lifecycle', source: 'absence' }],
      note: 'discovery:absence@2026-08-03T06:00:00.000Z',
    });
    const rows = await inForce(catalog);

    const recovery = await recover(catalog, { status: 'active' });

    expect(recovery?.row.ownedGroups).toEqual(['lifecycle']);
    expect(recovery?.row.patch.lifecycle).toEqual({ status: 'active' });
    expect(resolvedLifecycle(withRecovery(rows, recovery!.row))).toEqual({ status: 'active' });
  });

  // mergeLifecycle stores both with the graduation's own status and date, so only the credit tells.
  it.each([
    { name: 'a later date', source: 'litellm' },
    { name: 'a status-only sunset', source: 'models.dev' },
  ])('leaves a deprecation a feed reported after the graduation: $name', async ({ source }) => {
    const catalog = new FakeCatalogRepository();
    await appendAbsenceHistory(catalog);
    await lifecycleRow(catalog, '2026-10-01', GRADUATED, source);

    expect(await recover(catalog, { status: 'active' })).toBeNull();
  });

  it('leaves a deprecation a feed reported between the graduation and the row restating it', async () => {
    const catalog = new FakeCatalogRepository();
    await appendAbsenceHistory(catalog);
    await lifecycleRow(catalog, '2026-10-01', GRADUATED, 'litellm');
    await lifecycleRow(catalog, '2026-10-15', GRADUATED, 'absence');

    expect(await recover(catalog, { status: 'active' })).toBeNull();
  });

  it('recovers past a future date a claim reporting no sunset merged into the held deprecation', async () => {
    const catalog = new FakeCatalogRepository();
    await appendAbsenceHistory(catalog);
    await lifecycleRow(catalog, '2026-10-01', { ...GRADUATED, retirementDate: '2027-06-01' }, 'absence');

    expect(await recover(catalog, { status: 'active' })).not.toBeNull();
  });

  it('leaves a deprecation whose date moved after the graduation', async () => {
    const catalog = new FakeCatalogRepository();
    await appendAbsenceHistory(catalog);
    await lifecycleRow(catalog, '2026-10-01', { status: 'deprecated', deprecationDate: '2026-07-15' }, 'litellm');

    expect(await recover(catalog, { status: 'active' })).toBeNull();
  });

  it('leaves a graduation folded into a row whose sunset a source reported', async () => {
    const catalog = new FakeCatalogRepository();
    await lifecycleRow(
      catalog,
      '2026-08-03',
      GRADUATED,
      'models.dev',
      'discovery:models.dev@2026-08-03T06:00:00.000Z+discovery:absence@2026-08-03T06:00:00.000Z'
    );

    expect(await recover(catalog, { status: 'active' })).toBeNull();
  });

  it.each(['discovery', 'litellm'])('recovers a pure graduation whose lifecycle credit is %s', async source => {
    const catalog = new FakeCatalogRepository();
    await lifecycleRow(catalog, '2026-07-20', { status: 'active', deprecationDate: '2027-06-01' }, 'litellm');
    await lifecycleRow(catalog, '2026-08-03', GRADUATED, source, 'discovery:absence@2026-08-03T06:00:00.000Z');

    const recovery = await recover(catalog, { status: 'active' });

    expect(recovery?.row.patch.lifecycle).toEqual({ status: 'active', deprecationDate: '2027-06-01' });
  });

  it('leaves a deprecation with no graduation in its history', async () => {
    const catalog = new FakeCatalogRepository();
    await appendSeedRow(catalog);
    await lifecycleRow(catalog, '2026-08-03', GRADUATED, 'bedrock', 'discovery:bedrock@2026-08-03T06:00:00.000Z');

    expect(await recover(catalog)).toBeNull();
  });

  it('leaves a deprecation an earlier recovery row claimed as a sunset, so it cannot recover again', async () => {
    const catalog = new FakeCatalogRepository();
    await appendAbsenceHistory(catalog);
    // A recovery planned into a row that also carried a sunset some source reported that run.
    await lifecycleRow(
      catalog,
      '2026-09-10',
      GRADUATED,
      'litellm',
      `discovery:litellm@2026-09-10T06:00:00.000Z+${RECOVERY_NOTE}`
    );
    expect(await recover(catalog, { status: 'active' })).toBeNull();

    // Still so once a later row restates it under the absence credit.
    await lifecycleRow(catalog, '2026-09-11', GRADUATED, 'absence');
    expect(await recover(catalog, { status: 'active' })).toBeNull();
  });

  it('recovers over its own restored claim when an overlapping run restated the graduation', async () => {
    const catalog = new FakeCatalogRepository();
    const restored = { status: 'active' as const, deprecationDate: '2027-06-01' };
    await lifecycleRow(catalog, '2026-07-20', restored, 'litellm');
    await lifecycleRow(catalog, '2026-08-03', GRADUATED, 'absence', 'discovery:absence@2026-08-03T06:00:00.000Z');
    await lifecycleRow(catalog, '2026-09-10', restored, 'litellm', RECOVERY_NOTE);
    // A run that started before the recovery landed planned against the graduation and wrote after it.
    await lifecycleRow(catalog, '2026-09-11', GRADUATED, 'absence');

    const recovery = await recover(catalog);

    expect(recovery?.row.patch.lifecycle).toEqual(restored);
    expect(recovery?.graduatedAt).toEqual(at('2026-08-03'));
  });

  it('ignores a discovery row that claims no deprecation', async () => {
    const catalog = new FakeCatalogRepository();
    await appendAbsenceHistory(catalog);
    const history = await catalog.historyForModel(PROFILE_ID);
    const repair = history.find(row => row.note?.startsWith('discovery:absence-repair@')) as IModelCatalogRow;

    expect(planAbsenceRecovery(repair, history, { status: 'active' })).toBeNull();
  });

  it('plans the same recovery whatever order the history arrives in', async () => {
    const catalog = new FakeCatalogRepository();
    await appendAbsenceHistory(catalog);
    const row = discoveryRowOf(await inForce(catalog));
    const history = await catalog.historyForModel(PROFILE_ID);

    const plans = [history, [...history].reverse(), [...history.slice(2), ...history.slice(0, 2)]].map(order =>
      planAbsenceRecovery(row, order, { status: 'active' })
    );

    expect(plans[0]).not.toBeNull();
    for (const plan of plans) expect(plan).toEqual(plans[0]);
  });
});

describe('findAbsenceRecoveries', () => {
  const heard = (sighted: string[], sunsets: ReadonlySet<string> = NO_SUNSETS) => ({
    sighted: new Set(sighted),
    sunsets,
  });

  it('recovers a profile id sighted through its foundation id, whatever order the rows arrive in', async () => {
    const catalog = new FakeCatalogRepository();
    await appendAbsenceHistory(catalog);
    const rows = await inForce(catalog);

    for (const order of [rows, [...rows].reverse()]) {
      const recoveries = await findAbsenceRecoveries(order, heard([FOUNDATION_ID]), catalog, silent);
      expect(recoveries.map(recovery => recovery.modelId)).toEqual([PROFILE_ID]);
    }
  });

  it.each([
    { name: 'no provider listed it', writer: 'current' as const, sighted: ['anthropic.claude-opus-9'], sunsets: [] },
    { name: 'its deprecation is credited to a feed', writer: 'legacy' as const, sighted: [FOUNDATION_ID], sunsets: [] },
    {
      name: 'a source reported its foundation in a sunset this run',
      writer: 'current' as const,
      sighted: [FOUNDATION_ID],
      sunsets: [FOUNDATION_ID],
    },
  ])('reads no history for a model when $name', async ({ writer, sighted, sunsets }) => {
    const catalog = new FakeCatalogRepository();
    await appendAbsenceHistory(catalog, writer);
    const history = vi.spyOn(catalog, 'historyForModel');

    const recoveries = await findAbsenceRecoveries(
      await inForce(catalog),
      heard(sighted, new Set(sunsets)),
      catalog,
      silent
    );

    expect(recoveries).toEqual([]);
    expect(history).not.toHaveBeenCalled();
  });

  it('keeps at most four history reads in flight', async () => {
    const catalog = new FakeCatalogRepository();
    const ids = Array.from({ length: 9 }, (_, index) => `gpt-${index + 10}`);
    for (const id of ids) {
      await catalog.append({
        modelId: id,
        source: 'discovery',
        patch: testRecord({ id, name: id, backend: ModelBackend.OpenAI, lifecycle: GRADUATED }),
        ownedGroups: ['identity', 'lifecycle'],
        effectiveFrom: at('2026-08-03'),
        contributors: [
          { group: 'identity', source: 'openai' },
          { group: 'lifecycle', source: 'absence' },
        ],
        note: 'discovery:absence@2026-08-03T06:00:00.000Z',
      });
    }
    let active = 0;
    let peak = 0;
    const reader = {
      historyForModel: async (modelId: string) => {
        active += 1;
        peak = Math.max(peak, active);
        await new Promise(resolve => setTimeout(resolve, 1));
        active -= 1;
        return catalog.historyForModel(modelId);
      },
    };

    const recoveries = await findAbsenceRecoveries(await inForce(catalog), heard(ids), reader, silent);

    expect(recoveries.map(recovery => recovery.modelId).sort()).toEqual([...ids].sort());
    expect(peak).toBe(4);
  });

  it('skips a model whose history read fails and says so', async () => {
    const catalog = new FakeCatalogRepository();
    await appendAbsenceHistory(catalog);
    const warnings: string[] = [];
    const failing = { historyForModel: async () => Promise.reject(new Error('cursor timed out')) };

    const recoveries = await findAbsenceRecoveries(await inForce(catalog), heard([FOUNDATION_ID]), failing, {
      ...silent,
      warn: message => warnings.push(message),
    });

    expect(recoveries).toEqual([]);
    expect(warnings).toEqual([expect.stringContaining(`${PROFILE_ID} history read failed`)]);
  });
});

describe('sunsetsReported', () => {
  it('counts only the sunsets the writer would apply', () => {
    const contributions: SourceContribution[] = [
      {
        name: 'openai',
        kind: 'provider',
        records: [
          { modelId: 'typed-sunset', lifecycleEvidence: 'typed', patch: { lifecycle: { status: 'deprecated' } } },
          { modelId: 'past-date', lifecycleEvidence: 'typed', patch: { lifecycle: { deprecationDate: '2026-11-30' } } },
          // A provider page whose date a typed feed repeats is corroborated; one nobody repeats is not.
          { modelId: 'dated-docs', patch: { lifecycle: { status: 'deprecated', deprecationDate: '2027-02-01' } } },
          { modelId: 'lone-docs', patch: { lifecycle: { status: 'deprecated', deprecationDate: '2026-11-01' } } },
          { modelId: 'live', lifecycleEvidence: 'typed', patch: { lifecycle: { status: 'active' } } },
          {
            modelId: 'past-retirement',
            lifecycleEvidence: 'typed',
            patch: { lifecycle: { status: 'active', retirementDate: '2026-07-15' } },
          },
        ],
      },
      {
        name: 'litellm',
        kind: 'aggregator',
        records: [
          { modelId: 'lone-aggregator', lifecycleEvidence: 'typed', patch: { lifecycle: { status: 'deprecated' } } },
          {
            modelId: 'dated-docs',
            lifecycleEvidence: 'typed',
            patch: { lifecycle: { deprecationDate: '2027-02-01' } },
          },
        ],
      },
    ];
    const signals = planLifecycleSignals({
      contributions,
      catalogModelIds: new Set(contributions.flatMap(c => c.records.map(record => record.modelId))),
    });

    expect([...sunsetsReported(signals, '2026-12-01')].sort()).toEqual(['dated-docs', 'past-date', 'typed-sunset']);
  });
});
