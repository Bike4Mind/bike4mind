import {
  ConcurrencyConflictError,
  IBaseRepository,
  IMongoDocument,
  RepositoryPatch,
  RepositoryUpdateOptions,
} from '@bike4mind/common';
import mongoose from 'mongoose';
import { convertId } from '../utils/mongo';

/**
 * Reserved key in the `options` bag of `update`/`updateGuarded`: `{ unset: ['errorCode'] }` REMOVES
 * those fields from the stored document. Consumed here, never forwarded to Mongoose (it is not a
 * `findOneAndUpdate` option).
 *
 * `update(Partial<T>)` cannot otherwise express a removal. A doc read through `findById`/`findOne`
 * is a plain object, so `doc.field = undefined` leaves the KEY present with an `undefined` value,
 * and an `undefined` in `$set` is an absence to the driver rather than an instruction - the stored
 * value survives the write. Making `undefined` mean "remove" instead would change the meaning of
 * every partial write in the codebase, so removal is opt-in per call.
 *
 * Handled in both `_plainUpdate` and `_versionedUpdate`, so the guarded variant and the repos that
 * override with a non-`_id` identity filter (e.g. ArtifactModel) all honour it identically - a
 * caller must not be able to discover that one of them silently ignored it.
 */
const UNSET_OPTION = 'unset';

/**
 * Split the caller's options bag into the reserved `unset` field list and the genuine Mongoose
 * query options, and drop the unset keys from the `$set` document: Mongo refuses a write that
 * touches one path under both operators ("Updating the path 'x' would create a conflict at 'x'").
 *
 * Non-string and empty entries are ignored - `$unset` with a junk path is a silent no-op on the
 * server, and a caller passing one has a bug worth not amplifying into a write.
 */
const splitUnsetOption = (data: Record<string, unknown>, options?: Record<string, unknown>) => {
  const { [UNSET_OPTION]: unset, ...queryOptions } = (options ?? {}) as Record<string, unknown>;
  const fields = (Array.isArray(unset) ? unset : []).filter((f): f is string => typeof f === 'string' && f.length > 0);

  if (fields.length === 0) {
    return { setData: data, unsetOperand: null, queryOptions };
  }

  const setData = Object.fromEntries(Object.entries(data).filter(([key]) => !fields.includes(key)));
  return {
    setData,
    unsetOperand: Object.fromEntries(fields.map(field => [field, ''])),
    queryOptions,
  };
};

/**
 * A MongoDB-based base abstract repository
 */
abstract class BaseRepository<T extends IMongoDocument> implements IBaseRepository<T> {
  protected _txn: mongoose.mongo.ClientSession | null;
  constructor(protected model: mongoose.Model<T>) {
    this._txn = null;
  }

  set txn(value: mongoose.mongo.ClientSession | null) {
    this._txn = value;
  }

  async find(filter: Record<string, unknown>, options: Record<string, unknown> = {}) {
    // Separate projection from query options (skip, limit, sort, collation)
    const { skip, limit, sort, collation, ...projection } = options;

    let query = this.model.find(filter, Object.keys(projection).length > 0 ? projection : undefined);

    if (skip !== undefined) query = query.skip(Number(skip));
    if (limit !== undefined) query = query.limit(Number(limit));
    if (sort) query = query.sort(sort as any);
    if (collation) query = query.collation(collation as mongoose.mongo.CollationOptions);

    return (await query).map(d => d.toObject());
  }
  /** Resolves `null` on a miss, never `undefined`, so a caller's `!== null` guard holds. Same contract as `findById`. */
  async findOne(filter: Record<string, unknown>) {
    const result = await this.model.findOne(filter);
    return (result?.toJSON() ?? null) as T | null;
  }
  async create(data: Omit<T, 'id' | 'updatedAt' | 'createdAt'>) {
    // Sound for every T, but TS cannot prove a generic Omit<T> is the Partial<T> mongoose 9 takes.
    const result = await this.model.create(data as Partial<T>);
    return result.toObject();
  }
  /**
   * Look a row up by `_id`, reporting "no such row" for an id that cannot address one.
   *
   * A string that is not an ObjectId hex string can never match, so it is answered with `null`
   * rather than handed to Mongoose, which would raise a `CastError` from deep inside the driver.
   * That keeps the 404 with the caller's own `if (!doc) throw new NotFoundError(...)` instead of
   * an error-handler rule that cannot tell a caller's junk path param from a server-side cast.
   *
   * `isObjectIdOrHexString`, not `isValidObjectId` - the latter accepts a number and casts it to a
   * fabricated id. Same choice, for the same reason, as `usableObjectIds` in ../utils/mongo.
   *
   * Both misses report `null`. The row-not-found path used to resolve `undefined` while claiming
   * `T | null`, so a caller narrowing with `!== null` (apps/workers/src/queueHandlers/emailBatch.ts)
   * got past the guard and dereferenced it; two different miss values out of one method would be worse.
   */
  async findById(id: string) {
    if (!mongoose.isObjectIdOrHexString(id)) return null;
    const result = await this.model.findById(id);
    return (result?.toJSON() ?? null) as T | null;
  }
  /**
   * Update a document by id (last-writer-wins). The whole `data` field set is `$set` unconditionally,
   * so a concurrent write to a different field is silently overwritten. For lost-update-sensitive
   * writes use `updateGuarded`, which conditions the write on the read-time `__v` and throws
   * ConcurrencyConflictError instead of clobbering a racing writer.
   *
   * `options` is forwarded to `findOneAndUpdate` except for the reserved `unset` key; see
   * UNSET_OPTION for why clearing a field needs it.
   *
   * On a softDeletePlugin model a soft-deleted doc is skipped: the tombstone silently wins and this
   * resolves `null`. Pass `{ includeDeleted: true }` to write to it.
   */
  update(data: Partial<T>, options?: RepositoryUpdateOptions<T>): Promise<T | null>;
  update(data: RepositoryPatch<T>, options?: RepositoryUpdateOptions<T>): Promise<T | null>;
  async update(data: Partial<T>, options?: RepositoryUpdateOptions<T>): Promise<T | null> {
    if (!data.id) {
      throw new Error('id is required');
    }
    // Strip `id` from update data - it's used for identity only.
    const { id, ...updateData } = data;
    return this._plainUpdate({ _id: convertId(id) }, updateData as Record<string, unknown>, options);
  }
  /**
   * Opt-in optimistic-concurrency update. When `data` carries a numeric `__v` (a doc read via
   * findById/findOne, which retain it), the write is conditioned on that `__v` and bumps it, so a
   * stale write - one whose doc a concurrent writer already advanced - matches nothing and throws
   * ConcurrencyConflictError instead of silently clobbering the winner (last-writer-wins). When `data`
   * carries no numeric `__v` (a partial patch, or a `versionKey:false` model) it degrades to a plain
   * `$set`: no version precondition, no false conflicts - identical to `update`.
   *
   * HAZARD for callers: a function that calls `updateGuarded` on the SAME in-memory doc twice without
   * refreshing it between calls makes the second call carry a stale `__v` and throw. Capture the
   * returned (version-bumped) doc between writes: `doc = await repo.updateGuarded(doc)`.
   *
   * On a softDeletePlugin model a doc soft-deleted after the read resolves `null`, not a conflict:
   * the tombstone silently wins. Pass `{ includeDeleted: true }` to write to it.
   */
  updateGuarded(data: Partial<T>, options?: RepositoryUpdateOptions<T>): Promise<T | null>;
  updateGuarded(data: RepositoryPatch<T>, options?: RepositoryUpdateOptions<T>): Promise<T | null>;
  async updateGuarded(data: Partial<T>, options?: RepositoryUpdateOptions<T>): Promise<T | null> {
    if (!data.id) {
      throw new Error('id is required');
    }
    const { id, ...updateData } = data;
    return this._versionedUpdate({ _id: convertId(id) }, updateData as Record<string, unknown>, options);
  }
  /**
   * Shared plain-update core for `update` and the repos that override it with a non-`_id` identity
   * filter (e.g. ArtifactModel's custom `id`). Last-writer-wins: `$set` of `data`, no version
   * precondition. See `_versionedUpdate` for the opt-in guarded variant.
   */
  protected async _plainUpdate<D = T>(
    idFilter: Record<string, unknown>,
    data: Record<string, unknown>,
    options?: Record<string, unknown>,
    /**
     * Extra update operators merged beside the `$set` (e.g. a `$addToSet`). Lets a repo override
     * with a non-`$set` write while keeping this core's `__v` strip, query-option handling and
     * transaction propagation in one place. The `$set`/`$unset` this core builds win over any the
     * extra operators try to carry, so they cannot clobber the field set.
     */
    extraOps?: Record<string, unknown>
  ): Promise<D | null> {
    // Strip `__v` from the `$set`. A whole-doc `update` from a stale in-memory copy would otherwise
    // write the read-time version straight back, rewinding the monotonic counter `updateGuarded`
    // conditions on (findOneAndUpdate never auto-bumps `__v`) - a single plain write on the
    // collection would silently disarm every guarded writer on it. Plain `update` has no business
    // writing the version key: leave it untouched, neither writing nor bumping it.
    const { __v: _ignoredVersion, ...writable } = data as { __v?: unknown } & Record<string, unknown>;
    const { setData, unsetOperand, queryOptions } = splitUnsetOption(writable, options);
    const query = this.model.findOneAndUpdate(
      idFilter as mongoose.QueryFilter<T>,
      (unsetOperand
        ? { ...extraOps, $set: setData, $unset: unsetOperand }
        : { ...extraOps, $set: setData }) as mongoose.UpdateQuery<T>,
      { returnDocument: 'after', ...queryOptions }
    );
    // Only attach an explicit session when one is set. Passing `.session(null)` tells Mongoose "no
    // session", which overrides the global `transactionAsyncLocalStorage` propagation and silently
    // breaks atomicity for repo writes inside `withTransaction(async () => {...})`.
    if (this._txn) {
      query.session(this._txn);
    }
    const result = await query;
    return (result?.toJSON() as D) ?? null;
  }
  /**
   * Shared optimistic-concurrency core for `updateGuarded` and the repos that opt in with a non-`_id`
   * identity filter (e.g. ArtifactModel's custom `id`). `idFilter` is the identity predicate; `data`
   * is the field set to write and may carry a numeric `__v` read back from the doc. `__v` is stripped
   * out of `$set` and re-applied as an explicit `$inc: { __v: 1 }` - `findOneAndUpdate` does not
   * auto-bump the version key, and `$set`-ing the same key it is `$inc`-ing would collide.
   */
  protected async _versionedUpdate<D = T>(
    idFilter: Record<string, unknown>,
    data: Record<string, unknown>,
    options?: Record<string, unknown>
  ): Promise<D | null> {
    const { __v, ...writable } = data as { __v?: unknown } & Record<string, unknown>;
    const versioned = typeof __v === 'number';
    const { setData, unsetOperand, queryOptions } = splitUnsetOption(writable, options);

    const filter = (versioned ? { ...idFilter, __v } : { ...idFilter }) as mongoose.QueryFilter<T>;
    const update = {
      $set: setData,
      ...(unsetOperand ? { $unset: unsetOperand } : {}),
      ...(versioned ? { $inc: { __v: 1 } } : {}),
    } as mongoose.UpdateQuery<T>;

    const query = this.model.findOneAndUpdate(filter, update, { returnDocument: 'after', ...queryOptions });
    // Only attach an explicit session when one is set; .session(null) overrides
    // transactionAsyncLocalStorage propagation and silently breaks atomicity (see `_plainUpdate`).
    if (this._txn) {
      query.session(this._txn);
    }
    const result = await query;
    if (result) {
      return result.toJSON() as D;
    }
    // A versioned miss is ambiguous: either the row is gone, or a concurrent writer advanced `__v`
    // past ours. Only the race is worth surfacing; a genuine not-found keeps `update`'s null contract.
    if (versioned) {
      const existsQuery = this.model.exists(idFilter as mongoose.QueryFilter<T>);
      // A write that may reach a tombstone must also see one here, or a race on it reads as not-found.
      if (queryOptions.includeDeleted) existsQuery.setOptions({ includeDeleted: true });
      if (this._txn) existsQuery.session(this._txn);
      if (await existsQuery) {
        throw new ConcurrencyConflictError(this.model.modelName, { filter: idFilter });
      }
    }
    return null;
  }
  async updateMany(filter: Record<string, unknown>, data: Partial<T>, options?: RepositoryUpdateOptions<T>) {
    // Last-writer-wins, like `update`: a `$set` with no version precondition. There is no bulk
    // guarded variant - `updateGuarded` is per-document by design. Honours the reserved `unset` option.
    // On a softDeletePlugin model tombstones are silently skipped unless `options` carries
    // `includeDeleted: true`.
    const { setData, unsetOperand, queryOptions } = splitUnsetOption(data as Record<string, unknown>, options);
    const query = this.model.updateMany(
      filter,
      (unsetOperand ? { $set: setData, $unset: unsetOperand } : { $set: setData }) as mongoose.UpdateQuery<T>,
      queryOptions
    );
    // See `_plainUpdate` above: explicit `.session(null)` would defeat ALS propagation.
    if (this._txn) {
      query.session(this._txn);
    }
    return query;
  }
  /**
   * Delete by id. Routes to `softDeletePlugin` (soft delete) for the plugin-carrying models, or a
   * hard delete for the rest.
   *
   * HAZARD - do NOT pass `{ session }` here. Mongoose's `transactionAsyncLocalStorage` guard is a
   * key-PRESENCE check (`!Object.hasOwn(options, 'session')`), so passing `{ session: undefined }`
   * SETS the key and suppresses ALS injection: the delete then escapes the caller's
   * `withTransaction` and commits immediately, surviving a rollback - a data-loss path on hard
   * deletes (org-groups #1228, mechanism 2; same trap the `update`/`updateMany` `.session(null)`
   * note above guards against). Omitting the argument lets ALS inject the active session for
   * Mongoose-query (hard) deletes, and `withAlsSession` inside `softDeletePlugin` does the same for
   * the raw-driver soft-delete path. `_txn` is null on every path that reaches `delete()` (the only
   * `.txn` setter runs inside a `withTransaction` callback, which ALS already covers), so it is
   * deliberately not threaded here.
   */
  async delete(id: string): Promise<unknown> {
    return this.model.deleteOne({ _id: convertId(id) });
  }
  count(filter: Record<string, unknown>) {
    return this.model.countDocuments(filter);
  }
}

export default BaseRepository;
