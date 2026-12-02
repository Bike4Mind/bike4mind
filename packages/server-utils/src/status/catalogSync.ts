import type { StatusComponentDoc } from '@bike4mind/common/status';
import { StatusComponent } from '@bike4mind/database';
import type { StatusComponentDefinition } from './registry';

export interface CatalogSyncResult {
  inserted: number;
  updated: number;
  retired: number;
  /** One note per row the database refused; the rest of the catalog still synced. */
  warnings: string[];
}

const DUPLICATE_KEY = 11000;

interface BulkFailure {
  index?: number;
  code?: number;
  err?: { index?: number; code?: number };
}

const bulkFailures = (error: unknown): BulkFailure[] =>
  ([] as BulkFailure[]).concat((error as { writeErrors?: BulkFailure | BulkFailure[] }).writeErrors ?? []);
const codeOf = (failure: BulkFailure) => failure.code ?? failure.err?.code;
const indexOf = (failure: BulkFailure) => failure.index ?? failure.err?.index;

const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/**
 * Brings the stored components in line with the derived catalog. Structural fields follow the catalog;
 * what an admin can edit (name, description, order, visibility, thresholds) is only written on insert.
 */
export async function syncCatalog(
  definitions: readonly StatusComponentDefinition[],
  now: Date
): Promise<CatalogSyncResult> {
  const existing = await StatusComponent.find({}).lean<StatusComponentDoc[]>();
  const stored = new Map(existing.map(doc => [doc.key, doc]));
  const operations: Parameters<typeof StatusComponent.bulkWrite>[0] = [];
  const result: CatalogSyncResult = { inserted: 0, updated: 0, retired: 0, warnings: [] };

  for (const definition of definitions) {
    const current = stored.get(definition.key);
    if (!current) {
      operations.push({ insertOne: { document: { ...definition, probeKeys: definition.probeKeys ?? [] } } });
      result.inserted += 1;
      continue;
    }

    const set: Record<string, unknown> = {
      source: definition.source,
      monitoring: definition.monitoring,
      externallyMonitored: definition.externallyMonitored,
      group: definition.group,
      probeKeys: definition.probeKeys ?? [],
    };
    const unset: Record<string, ''> = {};
    if (current.retiredAt) unset.retiredAt = '';
    for (const field of ['contributorId', 'parentKey', 'vendor'] as const) {
      if (definition[field] !== undefined) set[field] = definition[field];
      else if (current[field] !== undefined) unset[field] = '';
    }

    const changed =
      Object.keys(unset).length > 0 ||
      Object.entries(set).some(
        ([field, value]) => !same(value, (current as unknown as Record<string, unknown>)[field])
      );
    if (!changed) continue;
    operations.push({
      updateOne: {
        filter: { key: definition.key },
        update: { $set: set, ...(Object.keys(unset).length > 0 ? { $unset: unset } : {}) },
      },
    });
    result.updated += 1;
  }

  const derived = new Set(definitions.map(definition => definition.key));
  for (const doc of existing) {
    if (derived.has(doc.key) || doc.retiredAt) continue;
    operations.push({ updateOne: { filter: { key: doc.key }, update: { $set: { retiredAt: now } } } });
    result.retired += 1;
  }

  if (operations.length === 0) return result;
  try {
    await StatusComponent.bulkWrite(operations, { ordered: false });
  } catch (error) {
    const failures = bulkFailures(error);
    if (failures.length === 0 || failures.some(failure => codeOf(failure) !== DUPLICATE_KEY)) throw error;
    for (const failure of failures) {
      const operation = operations[indexOf(failure) ?? -1];
      const key = operation && 'insertOne' in operation ? (operation.insertOne.document as { key?: string }).key : null;
      result.warnings.push(`catalog_sync_duplicate_key:${key ?? 'unknown'}`);
      if (key) result.inserted -= 1;
    }
  }
  return result;
}
