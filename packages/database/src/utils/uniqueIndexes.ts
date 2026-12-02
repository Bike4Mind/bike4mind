import { isDeepStrictEqual } from 'node:util';
import type { Collection, Schema } from 'mongoose';

export type IndexKeys = Record<string, 1 | -1>;

interface GuardedModel {
  readonly modelName: string;
  readonly schema: Pick<Schema, 'indexes'>;
  readonly collection: Pick<Collection, 'listIndexes'>;
  init(): Promise<unknown>;
}

const NAMESPACE_NOT_FOUND = 26;

export class UniqueIndexMissingError extends Error {
  constructor(modelName: string, keys: IndexKeys) {
    super(`${modelName}: the unique index on ${JSON.stringify(keys)} is not built yet`);
    this.name = 'UniqueIndexMissingError';
  }
}

const verified = new WeakMap<object, { init: Promise<unknown>; checks: Map<string, Promise<void>> }>();

const sameKeys = (a: Record<string, unknown>, b: Record<string, unknown>): boolean =>
  isDeepStrictEqual(Object.entries(a), Object.entries(b));

async function check(
  model: GuardedModel,
  init: Promise<unknown>,
  required: IndexKeys[],
  forbidTtl: boolean
): Promise<void> {
  // Where autoIndex is on, this waits for mongoose's own build; where the DatabaseMigrator builds indexes it is a
  // no-op. A failed build surfaces below as a missing index.
  await init.catch(() => undefined);
  const indexes = await model.collection
    .listIndexes()
    .toArray()
    .catch((error: unknown) => {
      if ((error as { code?: unknown } | null)?.code === NAMESPACE_NOT_FOUND) return [];
      throw error;
    });
  if (forbidTtl && indexes.some(index => index.expireAfterSeconds !== undefined)) {
    throw new Error(`${model.modelName}: documents in this collection must not expire`);
  }
  for (const keys of required) {
    const declared = model.schema
      .indexes()
      .find(([fields, options]) => options.unique === true && sameKeys(fields, keys))?.[1];
    if (!declared) throw new Error(`${model.modelName} declares no unique index on ${JSON.stringify(keys)}`);
    const built = indexes.some(
      index =>
        index.unique === true &&
        sameKeys(index.key, keys) &&
        Boolean(index.sparse) === Boolean(declared.sparse) &&
        isDeepStrictEqual(index.partialFilterExpression, declared.partialFilterExpression) &&
        index.expireAfterSeconds === declared.expireAfterSeconds
    );
    if (!built) throw new UniqueIndexMissingError(model.modelName, keys);
  }
}

/**
 * Throws unless the collection holds each schema-declared unique index on `required`; await it before a write whose
 * correctness rests on a duplicate-key error. A pass is cached as long as mongoose's own init() result (it resets that
 * on reconnect and dropDatabase); a failure is not cached.
 */
export function assertUniqueIndexes(
  model: GuardedModel,
  required: IndexKeys[],
  { forbidTtl = false }: { forbidTtl?: boolean } = {}
): Promise<void> {
  const init = model.init();
  let state = verified.get(model.collection);
  if (state?.init !== init) verified.set(model.collection, (state = { init, checks: new Map() }));
  const { checks } = state;
  const signature = JSON.stringify([required, forbidTtl]);
  const cached = checks.get(signature);
  if (cached) return cached;
  const pending = check(model, init, required, forbidTtl).catch((error: unknown) => {
    checks.delete(signature);
    throw error;
  });
  checks.set(signature, pending);
  return pending;
}
