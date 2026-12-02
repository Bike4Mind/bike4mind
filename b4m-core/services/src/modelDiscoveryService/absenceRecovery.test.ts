import { toModelInfo, type IModelCatalogRow, type RenderableModelRecord } from '@bike4mind/common';
import { mergeCatalogWithDrops, resolveCatalogRecords } from '@bike4mind/llm-adapters';
import { describe, expect, it, vi } from 'vitest';
import {
  ENRICHED_GROUPS,
  FOUNDATION_ID,
  GRADUATED,
  PROFILE_ID,
  appendProductionAbsenceHistory,
  appendSeedRow,
  at,
  enrichedRecord,
  profileRecord,
} from './__fixtures__/absenceHistory';
import { FakeCatalogRepository } from './__fixtures__/fakes';
import { findAbsenceRecoveries, planAbsenceRecovery } from './absenceRecovery';
import type { DiscoveryLogger } from './types';

const NOW = new Date('2026-12-01T10:00:00Z');
const READ_CTX = { apiKeys: null, isSelfHost: false, bedrockReachable: true };
const silent: DiscoveryLogger = { info: () => {}, warn: () => {}, error: () => {} };

const inForce = async (catalog: FakeCatalogRepository) => (await catalog.rowsInForceWithRejects(NOW)).rows;
const discoveryRowOf = (rows: IModelCatalogRow[]) =>
  rows.find(row => row.modelId === PROFILE_ID && row.source === 'discovery') as IModelCatalogRow;

/** What /api/models serves for the seeded profile id: the adapter literal overlaid with the rows. */
const served = (rows: IModelCatalogRow[]) =>
  mergeCatalogWithDrops([toModelInfo(profileRecord() as RenderableModelRecord)], rows, READ_CTX).models[0];
const resolvedLifecycle = (rows: IModelCatalogRow[]) => resolveCatalogRecords(rows).get(PROFILE_ID)?.record.lifecycle;

/** The discovery row in force swapped for the recovery's, which is what the run appends. */
const withRecovery = (rows: IModelCatalogRow[], row: IModelCatalogRow) =>
  rows.map(existing => (existing.modelId === row.modelId && existing.source === 'discovery' ? row : existing));

describe('planAbsenceRecovery', () => {
  it('cedes lifecycle to the seed for the graduation-repair-restatement sequence', async () => {
    const catalog = new FakeCatalogRepository();
    await appendProductionAbsenceHistory(catalog);
    const rows = await inForce(catalog);

    // Before: the restated deprecation is in force and the read path hides the model from its date.
    expect(resolvedLifecycle(rows)).toMatchObject(GRADUATED);
    expect(served(rows).deprecationDate).toBe(GRADUATED.deprecationDate);

    const recovery = planAbsenceRecovery(discoveryRowOf(rows), await catalog.historyForModel(PROFILE_ID), {
      status: 'active',
    });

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

  it('restores the lifecycle claim the row before the graduation made, with its credit', async () => {
    const catalog = new FakeCatalogRepository();
    await catalog.append({
      modelId: PROFILE_ID,
      source: 'discovery',
      patch: enrichedRecord({ status: 'active', deprecationDate: '2027-06-01' }),
      ownedGroups: [...ENRICHED_GROUPS, 'lifecycle'],
      effectiveFrom: at('2026-07-20'),
      contributors: [{ group: 'lifecycle', source: 'litellm' }],
    });
    await catalog.append({
      modelId: PROFILE_ID,
      source: 'discovery',
      patch: enrichedRecord(GRADUATED),
      ownedGroups: [...ENRICHED_GROUPS, 'lifecycle'],
      effectiveFrom: at('2026-08-03'),
      contributors: [{ group: 'lifecycle', source: 'absence' }],
      note: 'discovery:absence@2026-08-03T06:00:00.000Z',
    });
    const rows = await inForce(catalog);

    const recovery = planAbsenceRecovery(discoveryRowOf(rows), await catalog.historyForModel(PROFILE_ID), undefined);

    expect(recovery?.row.patch.lifecycle).toEqual({ status: 'active', deprecationDate: '2027-06-01' });
    expect(recovery?.row.ownedGroups).toContain('lifecycle');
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
      note: 'discovery:absence@2026-08-03T06:00:00.000Z',
    });
    const rows = await inForce(catalog);

    const recovery = planAbsenceRecovery(discoveryRowOf(rows), await catalog.historyForModel(PROFILE_ID), {
      status: 'active',
    });

    expect(recovery?.row.ownedGroups).toEqual(['lifecycle']);
    expect(recovery?.row.patch.lifecycle).toEqual({ status: 'active' });
    expect(resolvedLifecycle(withRecovery(rows, recovery!.row))).toEqual({ status: 'active' });
  });

  it('leaves a deprecation whose date moved after the graduation', async () => {
    const catalog = new FakeCatalogRepository();
    await appendProductionAbsenceHistory(catalog);
    // Two aggregators dated it earlier than the graduation: a vendor signal, not a restatement.
    await catalog.append({
      modelId: PROFILE_ID,
      source: 'discovery',
      patch: enrichedRecord({ status: 'deprecated', deprecationDate: '2026-07-15' }),
      ownedGroups: [...ENRICHED_GROUPS, 'lifecycle'],
      effectiveFrom: at('2026-10-01'),
      note: 'discovery:litellm+models.dev@2026-10-01T06:00:00.000Z',
    });
    const rows = await inForce(catalog);

    expect(planAbsenceRecovery(discoveryRowOf(rows), await catalog.historyForModel(PROFILE_ID), undefined)).toBeNull();
  });

  it('leaves a deprecation with no graduation in its history', async () => {
    const catalog = new FakeCatalogRepository();
    await appendSeedRow(catalog);
    await catalog.append({
      modelId: PROFILE_ID,
      source: 'discovery',
      patch: enrichedRecord(GRADUATED),
      ownedGroups: [...ENRICHED_GROUPS, 'lifecycle'],
      effectiveFrom: at('2026-08-03'),
      note: 'discovery:bedrock@2026-08-03T06:00:00.000Z',
    });
    const rows = await inForce(catalog);

    expect(planAbsenceRecovery(discoveryRowOf(rows), await catalog.historyForModel(PROFILE_ID), undefined)).toBeNull();
  });

  it('leaves a deprecation a lifecycle claim since the graduation moved away from and back to', async () => {
    const catalog = new FakeCatalogRepository();
    await appendProductionAbsenceHistory(catalog);
    for (const [day, lifecycle] of [
      ['2026-10-01', { status: 'active' }],
      ['2026-10-15', GRADUATED],
    ] as const) {
      await catalog.append({
        modelId: PROFILE_ID,
        source: 'discovery',
        patch: enrichedRecord(lifecycle),
        ownedGroups: [...ENRICHED_GROUPS, 'lifecycle'],
        effectiveFrom: at(day),
      });
    }
    const rows = await inForce(catalog);

    expect(planAbsenceRecovery(discoveryRowOf(rows), await catalog.historyForModel(PROFILE_ID), undefined)).toBeNull();
  });

  it('ignores a discovery row that claims no deprecation', async () => {
    const catalog = new FakeCatalogRepository();
    await appendProductionAbsenceHistory(catalog);
    const history = await catalog.historyForModel(PROFILE_ID);
    const repair = history.find(row => row.note?.startsWith('discovery:absence-repair@')) as IModelCatalogRow;

    expect(planAbsenceRecovery(repair, history, { status: 'active' })).toBeNull();
  });

  it('resolves the same lifecycle whatever order the rows arrive in, before and after recovery', async () => {
    const catalog = new FakeCatalogRepository();
    await appendProductionAbsenceHistory(catalog);
    await catalog.append({
      modelId: PROFILE_ID,
      source: 'operator',
      patch: { rank: 3 },
      ownedGroups: ['presentation'],
      effectiveFrom: at('2026-09-10'),
      note: 'pinned rank',
    });
    const before = await inForce(catalog);
    const recovery = planAbsenceRecovery(discoveryRowOf(before), await catalog.historyForModel(PROFILE_ID), {
      status: 'active',
    });
    const after = withRecovery(before, recovery!.row);

    for (const rows of [before, after]) {
      const orders = [rows, [...rows].reverse(), [...rows.slice(1), rows[0]]];
      const lifecycles = orders.map(resolvedLifecycle);
      const dates = orders.map(order => served(order).deprecationDate);
      expect(new Set(lifecycles.map(lifecycle => JSON.stringify(lifecycle))).size).toBe(1);
      expect(new Set(dates).size).toBe(1);
    }
  });
});

describe('findAbsenceRecoveries', () => {
  it('recovers a profile id sighted through its foundation id', async () => {
    const catalog = new FakeCatalogRepository();
    await appendProductionAbsenceHistory(catalog);

    const recoveries = await findAbsenceRecoveries(await inForce(catalog), new Set([FOUNDATION_ID]), catalog, silent);

    expect(recoveries.map(recovery => recovery.modelId)).toEqual([PROFILE_ID]);
  });

  it('reads no history for a model no provider listed', async () => {
    const catalog = new FakeCatalogRepository();
    await appendProductionAbsenceHistory(catalog);
    const history = vi.spyOn(catalog, 'historyForModel');

    const recoveries = await findAbsenceRecoveries(
      await inForce(catalog),
      new Set(['anthropic.claude-opus-9']),
      catalog,
      silent
    );

    expect(recoveries).toEqual([]);
    expect(history).not.toHaveBeenCalled();
  });

  it('skips a model whose history read fails and says so', async () => {
    const catalog = new FakeCatalogRepository();
    await appendProductionAbsenceHistory(catalog);
    const warnings: string[] = [];
    const rows = await inForce(catalog);
    const failing = { historyForModel: async () => Promise.reject(new Error('cursor timed out')) };

    const recoveries = await findAbsenceRecoveries(rows, new Set([FOUNDATION_ID]), failing, {
      ...silent,
      warn: message => warnings.push(message),
    });

    expect(recoveries).toEqual([]);
    expect(warnings).toEqual([expect.stringContaining(`${PROFILE_ID} history read failed`)]);
  });
});
