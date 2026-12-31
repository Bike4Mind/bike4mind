import mongoose, { type PipelineStage, type Schema } from 'mongoose';
import {
  INCLUDE_TEMPORARY_SESSIONS_OPTION,
  assertSessionNotTemporary,
  resolveSessionRetentionMode,
  type SessionRetentionMode,
} from '@bike4mind/common';

/**
 * Fail-closed retention for temporary sessions (see b4m-core/common/src/sessionRetention.ts).
 *
 * Reads: every find/findOne/countDocuments/distinct/aggregate on the Session model excludes
 * temporary sessions unless the query
 *   - pins ONE session by `_id` (opening a specific session: chat turns, the admin panel, by-id
 *     routes - each by-id writer that moves content elsewhere has its own assertSessionNotTemporary),
 *   - names `retentionMode` itself (the caller has taken the decision over), or
 *   - sets the `includeTemporary` option (deletion, purge and data-subject paths that must reach every row).
 * An `_id: { $in: [...] }` list is a listing, not an open, so it is filtered too. A new list or
 * search path is therefore safe without knowing the mode exists. Artifacts made in a temporary
 * session reuse the same read rule (excludeTemporaryReads, applied in ArtifactModel).
 *
 * Writes: a temporary session can never hold a share. A save, update or replace that grants one
 * (users, groups, spaces, isGlobalRead, isGlobalWrite) is refused here. Hooked: save, updateOne,
 * findOneAndUpdate, updateMany, replaceOne, findOneAndReplace. Not hooked: bulkWrite and insertMany,
 * which also skip the save backstop below; no Session writer uses them, and a new one must check
 * the mode itself.
 */
export const TEMPORARY_SESSION_EXCLUSION = { retentionMode: { $ne: 'temporary' } } as const;

const READ_OPS = ['find', 'findOne', 'countDocuments', 'distinct'] as const;
const FIRST_ONLY_STAGES = ['$geoNear', '$search', '$searchMeta', '$vectorSearch'];
const SHARING_ARRAY_KEYS = ['users', 'groups', 'spaces'];
const SHARING_FLAG_KEYS = ['isGlobalRead', 'isGlobalWrite'];

// One plain value, not an operator object like `{ $in }` or `{ $exists }`, which still reads many rows.
export function isOneId(value: unknown): boolean {
  return typeof value === 'string' || value instanceof mongoose.Types.ObjectId;
}

function pinsOneSession(filter: Record<string, unknown>): boolean {
  return isOneId(filter._id);
}

type OpensOne = (filter: Record<string, unknown>) => boolean;

export function shouldExcludeTemporary(
  filter: Record<string, unknown>,
  options: Record<string, unknown>,
  opensOne: OpensOne = pinsOneSession
): boolean {
  if (options[INCLUDE_TEMPORARY_SESSIONS_OPTION] === true) return false;
  if ('retentionMode' in filter) return false;
  return !opensOne(filter);
}

/**
 * The read half of this plugin, shared with the Artifact model: hides `retentionMode: 'temporary'`
 * rows from every read unless `opensOne(filter)` says the read opens one row (or one chat).
 */
export function excludeTemporaryReads(schema: Schema, opensOne: OpensOne): void {
  for (const op of READ_OPS) {
    schema.pre(op, function () {
      if (
        shouldExcludeTemporary(
          this.getFilter() as Record<string, unknown>,
          this.getOptions() as Record<string, unknown>,
          opensOne
        )
      ) {
        this.where(TEMPORARY_SESSION_EXCLUSION);
      }
    });
  }

  schema.pre('aggregate', function () {
    if (this.options?.[INCLUDE_TEMPORARY_SESSIONS_OPTION] === true) return;
    const pipeline = this.pipeline();
    // These stages (and a `$match` holding `$text`) must stay first, so the exclusion goes right after them.
    const first = pipeline[0];
    const firstOnly =
      first &&
      (FIRST_ONLY_STAGES.some(stage => stage in first) ||
        ('$match' in first && isRecord(first.$match) && '$text' in first.$match));
    const at = firstOnly ? 1 : 0;
    pipeline.splice(at, 0, { $match: TEMPORARY_SESSION_EXCLUSION } as PipelineStage.Match);
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function rootKey(path: string): string {
  return path.split('.')[0] ?? path;
}

function setGrantsShare(fields: Record<string, unknown>): boolean {
  return Object.entries(fields).some(([path, value]) => {
    const key = rootKey(path);
    if (SHARING_FLAG_KEYS.includes(key)) return value === true;
    if (!SHARING_ARRAY_KEYS.includes(key)) return false;
    return !(Array.isArray(value) && value.length === 0) && value != null;
  });
}

/** True when an update could leave the matched session shared; revocations pass. */
export function updateGrantsShare(update: unknown): boolean {
  if (Array.isArray(update)) {
    return update.some(stage => isRecord(stage) && Object.values(stage).some(f => isRecord(f) && setGrantsShare(f)));
  }
  if (!isRecord(update)) return false;
  const plainFields = Object.fromEntries(Object.entries(update).filter(([key]) => !key.startsWith('$')));
  if (setGrantsShare(plainFields)) return true;
  if (isRecord(update.$set) && setGrantsShare(update.$set)) return true;
  return ['$push', '$addToSet'].some(
    op =>
      isRecord(update[op]) && Object.keys(update[op] as object).some(path => SHARING_ARRAY_KEYS.includes(rootKey(path)))
  );
}

type ShareState = {
  retentionMode?: string | null;
  users?: unknown[];
  groups?: unknown[];
  spaces?: unknown[];
  isGlobalRead?: boolean;
  isGlobalWrite?: boolean;
};

function isShared(doc: ShareState): boolean {
  return Boolean(
    doc.users?.length || doc.groups?.length || doc.spaces?.length || doc.isGlobalRead || doc.isGlobalWrite
  );
}

export function temporarySessionPlugin(schema: Schema): void {
  excludeTemporaryReads(schema, pinsOneSession);

  schema.pre('save', function () {
    // Backstop for writers that bypass sessionService.createSession (imports, direct repository
    // creates): a surface that is always temporary is temporary however the row was made.
    if (this.isNew) {
      const mode = resolveSessionRetentionMode(
        this.get('surface') as string | undefined,
        this.get('retentionMode') as SessionRetentionMode | undefined
      );
      if (mode) this.set('retentionMode', mode);
    }
    const doc = this.toObject() as ShareState;
    if (isShared(doc)) assertSessionNotTemporary(doc, 'share');
  });

  schema.pre(['updateOne', 'findOneAndUpdate', 'updateMany', 'replaceOne', 'findOneAndReplace'], async function () {
    if (!updateGrantsShare(this.getUpdate())) return;
    const temporary = await this.model
      .exists({ ...this.getFilter(), retentionMode: 'temporary' })
      .setOptions({ includeDeleted: true });
    if (temporary) assertSessionNotTemporary({ retentionMode: 'temporary' }, 'share');
  });
}
