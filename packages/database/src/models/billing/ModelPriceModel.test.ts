import { describe, it, expect, beforeEach } from 'vitest';
import { ModelPrice, modelPriceRepository, rowsInForcePipeline } from './ModelPriceModel';
import { SEED_NOTE } from '../../seeds/seedModelPrices';
import { setupMongoTest } from '../../__test__/utils';

const tier = { input: 2e-6, output: 8e-6 };

describe('ModelPriceRepository', () => {
  setupMongoTest();

  beforeEach(async () => {
    await ModelPrice.deleteMany({});
  });

  it('round-trips audio tier fields (undeclared sub-schema fields get silently stripped)', async () => {
    await modelPriceRepository.append({
      modelId: 'gpt-realtime-x',
      unit: 'per_token',
      pricing: { '0': { ...tier, audio_input: 32e-6, audio_cache_read: 0.4e-6, audio_output: 64e-6 } },
      effectiveFrom: new Date('2026-07-01T00:00:00Z'),
      note: SEED_NOTE,
    });

    const [row] = await modelPriceRepository.rowsInForce(new Date('2026-07-15T00:00:00Z'));
    expect(row.pricing['0']).toMatchObject({ audio_input: 32e-6, audio_cache_read: 0.4e-6, audio_output: 64e-6 });
  });

  it('round-trips a row including the pricing tier map', async () => {
    await modelPriceRepository.append({
      modelId: 'gpt-x',
      unit: 'per_token',
      pricing: { '200000': { ...tier, cache_read: 1e-6, cache_write: 3e-6 } },
      effectiveFrom: new Date('2026-07-01T00:00:00Z'),
      note: SEED_NOTE,
    });

    const [row] = await modelPriceRepository.rowsInForce(new Date('2026-07-15T00:00:00Z'));
    expect(row.modelId).toBe('gpt-x');
    expect(row.pricing['200000']).toMatchObject({ input: 2e-6, output: 8e-6, cache_read: 1e-6, cache_write: 3e-6 });
  });

  it('returns the appended row with a JSON-serializable pricing map', async () => {
    const pricing = { '0': { ...tier, cache_read: 2.5e-7, cache_write: 1.25e-5 } };
    const row = await modelPriceRepository.append({
      modelId: 'gpt-x',
      unit: 'per_token',
      pricing,
      effectiveFrom: new Date('2026-07-01T00:00:00Z'),
      note: 'invoice X',
    });

    // The admin reprice endpoint res.json()s this row; a Mongoose Map serializes as {}.
    expect(JSON.parse(JSON.stringify(row)).pricing).toEqual(pricing);
    expect(row?.id).toEqual(expect.any(String));
  });

  it('round-trips repricedBy and returns it in history', async () => {
    await modelPriceRepository.append({
      modelId: 'gpt-x',
      unit: 'per_token',
      pricing: { '0': tier },
      effectiveFrom: new Date('2026-07-01T00:00:00Z'),
      note: 'invoice X',
      repricedBy: 'admin-1',
    });

    const [row] = await modelPriceRepository.historyForModel('gpt-x');
    expect(row.repricedBy).toBe('admin-1');
  });

  it('rowsInForce returns the newest effective row per model and unit, ignoring future rows', async () => {
    const base = { modelId: 'gpt-x', unit: 'per_token' as const, pricing: { '200000': tier } };
    await modelPriceRepository.append({ ...base, effectiveFrom: new Date('2026-06-01T00:00:00Z'), note: 'june' });
    await modelPriceRepository.append({ ...base, effectiveFrom: new Date('2026-07-01T00:00:00Z'), note: 'july' });
    await modelPriceRepository.append({ ...base, effectiveFrom: new Date('2026-08-01T00:00:00Z'), note: 'august' });
    await modelPriceRepository.append({
      modelId: 'gpt-x',
      unit: 'per_minute',
      pricing: { '1': { input: 0.06, output: 0 } },
      effectiveFrom: new Date('2026-06-15T00:00:00Z'),
    });

    const rows = await modelPriceRepository.rowsInForce(new Date('2026-07-15T00:00:00Z'));
    expect(rows).toHaveLength(2);
    const perToken = rows.find(r => r.unit === 'per_token');
    const perMinute = rows.find(r => r.unit === 'per_minute');
    expect(perToken?.note).toBe('july');
    expect(perMinute?.pricing['1'].input).toBe(0.06);
  });

  it('rowsInForce returns each row with its id (the aggregation skips virtuals), for the UsageEvent price stamp', async () => {
    const appended = await modelPriceRepository.append({
      modelId: 'gpt-x',
      unit: 'per_token',
      pricing: { '200000': tier },
      effectiveFrom: new Date('2026-07-01T00:00:00Z'),
    });

    const [row] = await modelPriceRepository.rowsInForce(new Date('2026-07-15T00:00:00Z'));
    expect(row.id).toBe(String(appended!._id));
  });

  it('newestRowsWithNote returns the newest row carrying the note, skipping newer rows with other notes', async () => {
    const base = { modelId: 'gpt-x', unit: 'per_token' as const, pricing: { '200000': tier } };
    await modelPriceRepository.append({ ...base, effectiveFrom: new Date('2026-06-01T00:00:00Z'), note: SEED_NOTE });
    await modelPriceRepository.append({
      ...base,
      pricing: { '200000': { input: 1e-6, output: 4e-6 } },
      effectiveFrom: new Date('2026-07-01T00:00:00Z'),
      note: SEED_NOTE,
    });
    await modelPriceRepository.append({
      ...base,
      effectiveFrom: new Date('2026-08-01T00:00:00Z'),
      note: 'discovery:x',
    });

    const rows = await modelPriceRepository.newestRowsWithNote(SEED_NOTE);
    expect(rows).toHaveLength(1);
    expect(rows[0].effectiveFrom.toISOString()).toBe('2026-07-01T00:00:00.000Z');
    expect(rows[0].pricing['200000'].input).toBe(1e-6);
  });

  it('historyForModel returns all rows newest first', async () => {
    const base = { modelId: 'gpt-x', unit: 'per_token' as const, pricing: { '200000': tier } };
    await modelPriceRepository.append({ ...base, effectiveFrom: new Date('2026-06-01T00:00:00Z') });
    await modelPriceRepository.append({ ...base, effectiveFrom: new Date('2026-07-01T00:00:00Z') });

    const history = await modelPriceRepository.historyForModel('gpt-x');
    expect(history).toHaveLength(2);
    expect(history[0].effectiveFrom.toISOString()).toBe('2026-07-01T00:00:00.000Z');
  });

  it('serves rowsInForce from an index with no blocking in-memory sort', async () => {
    // Without a dedicated { effectiveFrom: -1 } index this read COLLSCANs and sorts in
    // memory on every model-list cache rebuild and on every voice settlement.
    const base = { modelId: 'gpt-x', unit: 'per_token' as const, pricing: { '200000': tier } };
    await modelPriceRepository.append({ ...base, effectiveFrom: new Date('2026-06-01T00:00:00Z') });
    await modelPriceRepository.append({ ...base, effectiveFrom: new Date('2026-07-01T00:00:00Z') });
    await ModelPrice.ensureIndexes();

    const plan = await ModelPrice.collection
      .aggregate(rowsInForcePipeline(new Date('2026-07-15T00:00:00Z')))
      .explain('queryPlanner');

    const planned = JSON.stringify(plan);
    // Naming the index matters: asserting IXSCAN alone would also pass on the compound
    // unique index, which cannot serve an effectiveFrom-only range or sort.
    expect(planned).toContain('"indexName":"effectiveFrom_-1"');
    expect(planned).not.toContain('"stage":"SORT"');
  });

  it('rejects units outside the enum', async () => {
    await expect(
      modelPriceRepository.append({
        modelId: 'gpt-x',
        unit: 'per_wish' as never,
        pricing: { '1': tier },
        effectiveFrom: new Date(),
      })
    ).rejects.toThrow(/unit/);
  });
});
