import { mongoose } from '@bike4mind/database';
import {
  DELETED_USER_ID,
  DELETED_USER_OBJECT_ID,
  deletedUserValue,
  redactedValue,
  uniqueIndexPaths,
} from './placeholder';
import { DATA_HOLDER_REGISTRY } from './registry/index';
import { alsoRedactOf, referencesOf } from './registryStructure';
import {
  isNonNullCondition,
  isShadowedCollectionAlias,
  type DataHolderRegistry,
  type RetentionCountsFrom,
  type UserReference,
} from './types';

/**
 * The date field each model's policy period counts from. Where a model records several actions
 * (a note's author and its later editor), the field is the latest of them (`updatedAt` on a
 * timestamped model), so no reference on the document expires before its own action does.
 * `retentionEnforcement.test.ts` requires an entry for every core model with a policy-retained reference.
 */
export const RETENTION_ANCHOR_FIELDS: Readonly<Record<string, string>> = {
  AdminAccessReview: 'completedAt',
  // Required on every row, and no action on an approval can come after it.
  AdminApproval: 'expiresAt',
  AdminAuditLog: 'occurredAt',
  AdminUserNote: 'updatedAt',
  // A revision copies the note's createdAt; updatedAt is when its editor acted.
  AdminUserNoteRevision: 'updatedAt',
  BillingEvent: 'updatedAt',
  CreditLot: 'updatedAt',
  CreditTransaction: 'updatedAt',
  CuratedCatalogVersion: 'publishedAt',
  FailedRefund: 'createdAt',
  ImageModerationIncident: 'updatedAt',
  OrganizationAuditEvent: 'occurredAt',
  PaymentReview: 'updatedAt',
  PaymentRiskAction: 'updatedAt',
  ReferralSubscriptionReward: 'updatedAt',
  SignupGrantReleaseBatch: 'createdAt',
  SpaceAuditEvent: 'createdAt',
  SpendAlert: 'updatedAt',
  SpendFreeze: 'updatedAt',
  Subscription: 'updatedAt',
  UserSubscription: 'updatedAt',
};

const PAGE_SIZE = 200;
// Matches subjectMatcher.ts, which this module does not import: its account-purge imports load the app config.
const QUERY_MAX_TIME_MS = 60_000;
const DAY_MS = 86_400_000;
// A placeholder written with a row id keeps the zero timestamp prefix (placeholder.ts).
const PLACEHOLDER_ID_PREFIX = '0'.repeat(8);

type StoredDocument = mongoose.mongo.WithId<mongoose.mongo.Document>;

type PolicyReference = UserReference & {
  action: 'retain';
  retention: { expiresBy: 'policy'; years: number; countsFrom?: RetentionCountsFrom };
};

export type RetentionTarget = { model: string; reference: PolicyReference; anchorField: string; cutoff: Date };

export type RetentionGapReason =
  | 'noCountsFrom'
  | 'noAnchorField'
  | 'unregisteredModel'
  | 'matchedByEmail'
  | 'personalScope'
  | 'unsupportedPath'
  // Another reference to the same person on the document is a gap, so anonymizing this one alone
  // would leave them identifiable (`requestedBy.id` beside `requestedBy.selfIds` and `requestedBy.email`).
  | 'partialDocument';

/** A policy-retained reference the job cannot enforce yet; it is kept and reported. */
export type RetentionGap = { model: string; path: string; reason: RetentionGapReason };

export type RetentionPlan = { targets: RetentionTarget[]; gaps: RetentionGap[] };

export type RetentionEnforcementMode = 'shadow' | 'enforce';

export type RetentionTargetResult = {
  model: string;
  path: string;
  /** References past their period whose person no longer has an account. */
  expired: number;
  /** References past their period whose person still has an account: kept, the period runs from erasure. */
  heldByLivingAccount: number;
  anonymized: number;
};

export type RetentionEnforcementResult = {
  mode: RetentionEnforcementMode;
  targets: RetentionTargetResult[];
  gaps: RetentionGap[];
  failures: Array<{ model: string; path: string; error: unknown }>;
  /** True when the deadline stopped the run before every target was read to the end. */
  incomplete: boolean;
};

export type RetentionEnforcementOptions = {
  mode: RetentionEnforcementMode;
  now?: Date;
  /** Epoch ms after which no new page is read. */
  deadline?: number;
  registry?: DataHolderRegistry;
  anchorFields?: Readonly<Record<string, string>>;
  /** The ids among `ids` that still belong to an account. */
  existingUserIds?: (ids: readonly mongoose.Types.ObjectId[]) => Promise<ReadonlySet<string>>;
};

/**
 * The date before which a record's period has ended. A financial year ends within a year of any
 * date in it, so counting one extra year never expires a record early, whatever the year-end.
 */
export function retentionCutoff(now: Date, years: number, countsFrom: RetentionCountsFrom): Date {
  const cutoff = new Date(now);
  cutoff.setUTCFullYear(cutoff.getUTCFullYear() - years - (countsFrom === 'financialYearEnd' ? 1 : 0));
  return cutoff;
}

function isPolicyReference(reference: UserReference): reference is PolicyReference {
  return reference.action === 'retain' && reference.retention.expiresBy === 'policy';
}

function gapReason(
  model: string,
  reference: PolicyReference,
  anchorField: string | undefined
): RetentionGapReason | null {
  if (!reference.retention.countsFrom) return 'noCountsFrom';
  if (!anchorField) return 'noAnchorField';
  const schema = mongoose.models[model]?.schema;
  if (!schema) return 'unregisteredModel';
  if (reference.matchBy === 'email') return 'matchedByEmail';
  if (reference.scope === 'personal') return 'personalScope';
  const instance = schema.path(reference.path)?.instance;
  // Arrays and keys inside arrays need positional writes; this job handles scalar ids only.
  if (instance !== 'ObjectId' && instance !== 'String') return 'unsupportedPath';
  return null;
}

/** Every policy-retained reference in `registry`, split into what the job can enforce and what it reports. */
export function planRetention(
  now: Date,
  registry: DataHolderRegistry = DATA_HOLDER_REGISTRY,
  anchorFields: Readonly<Record<string, string>> = RETENTION_ANCHOR_FIELDS
): RetentionPlan {
  const plan: RetentionPlan = { targets: [], gaps: [] };
  for (const [model, holder] of Object.entries(registry)) {
    if (isShadowedCollectionAlias(holder, registry)) continue;
    for (const reference of referencesOf(holder)) {
      if (!isPolicyReference(reference)) continue;
      const anchorField = anchorFields[model];
      const reason = gapReason(model, reference, anchorField);
      if (reason || !anchorField || !reference.retention.countsFrom) {
        plan.gaps.push({ model, path: reference.path, reason: reason ?? 'noAnchorField' });
        continue;
      }
      const cutoff = retentionCutoff(now, reference.retention.years, reference.retention.countsFrom);
      plan.targets.push({ model, reference, anchorField, cutoff });
    }
  }
  return withholdPartialDocuments(plan);
}

/** The object a nested path describes a person through (`requestedBy` for `requestedBy.id`); null at top level. */
function personPrefix(path: string): string | null {
  return path.includes('.') ? path.slice(0, path.lastIndexOf('.')) : null;
}

function withholdPartialDocuments(plan: RetentionPlan): RetentionPlan {
  const gapPrefixes = new Set(
    plan.gaps.flatMap(gap => {
      const prefix = personPrefix(gap.path);
      return prefix ? [`${gap.model}:${prefix}`] : [];
    })
  );
  const partial = (target: RetentionTarget) => {
    const prefix = personPrefix(target.reference.path);
    return prefix !== null && gapPrefixes.has(`${target.model}:${prefix}`);
  };
  return {
    targets: plan.targets.filter(target => !partial(target)),
    gaps: [
      ...plan.gaps,
      ...plan.targets
        .filter(partial)
        .map(target => ({ model: target.model, path: target.reference.path, reason: 'partialDocument' as const })),
    ],
  };
}

function whereFilter(reference: UserReference): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(reference.where ?? {}).map(([path, condition]) => [
      path,
      isNonNullCondition(condition) ? { $ne: null } : condition,
    ])
  );
}

function valueAt(document: StoredDocument, path: string): unknown {
  return path.split('.').reduce<unknown>((value, key) => {
    if (value === null || typeof value !== 'object') return undefined;
    return (value as Record<string, unknown>)[key];
  }, document);
}

/** The account id a stored value names, or null for a placeholder, a system actor or anything else. */
function accountId(value: unknown): mongoose.Types.ObjectId | null {
  const hex = value instanceof mongoose.mongo.ObjectId ? value.toHexString() : typeof value === 'string' ? value : null;
  if (!hex || !mongoose.isObjectIdOrHexString(hex) || hex.length !== 24) return null;
  if (hex.startsWith(PLACEHOLDER_ID_PREFIX)) return null;
  return new mongoose.Types.ObjectId(hex);
}

async function defaultExistingUserIds(ids: readonly mongoose.Types.ObjectId[]): Promise<ReadonlySet<string>> {
  const users = await mongoose
    .model('User')
    .find({ _id: { $in: ids } }, { _id: 1 })
    .lean<Array<{ _id: mongoose.Types.ObjectId }>>()
    .maxTimeMS(QUERY_MAX_TIME_MS);
  return new Set(users.map(user => String(user._id)));
}

/**
 * A required field in a unique index (`ReferralSubscriptionReward.invoiceId`) cannot share one
 * redacted value across rows, so it keeps the row id: the second write would otherwise hit E11000.
 */
function uniqueRedactedValue(path: string, instance: string, rowId: unknown): unknown {
  if (instance === 'ObjectId') return deletedUserValue(DELETED_USER_OBJECT_ID, 'userId', rowId);
  return `${String(redactedValue(path, instance))}-${String(rowId)}`;
}

/** The erased person's reference becomes the placeholder; the fields that describe them are cleared. */
function anonymizeUpdate(
  target: RetentionTarget,
  document: StoredDocument,
  value: unknown
): mongoose.mongo.UpdateFilter<StoredDocument> {
  const schema = mongoose.model<unknown>(target.model).schema;
  const { reference } = target;
  const unique = uniqueIndexPaths(schema);
  const $set: Record<string, unknown> = {
    [reference.path]: deletedUserValue(value, 'userId', unique.has(reference.path) ? document._id : undefined),
  };
  const $unset: Record<string, ''> = {};
  for (const path of [...alsoRedactOf(reference), ...(reference.identifies ?? [])]) {
    const type = schema.path(path);
    if (!type?.isRequired) $unset[path] = '';
    else if (unique.has(path)) $set[path] = uniqueRedactedValue(path, type.instance, document._id);
    else $set[path] = redactedValue(path, type.instance);
  }
  return Object.keys($unset).length ? { $set, $unset } : { $set };
}

async function enforceTarget(
  target: RetentionTarget,
  options: Required<Pick<RetentionEnforcementOptions, 'mode' | 'deadline' | 'existingUserIds'>>,
  result: RetentionTargetResult
): Promise<boolean> {
  const { model, reference, anchorField, cutoff } = target;
  // The ObjectId bound keeps the scan on the _id index. It only ever delays: a row backfilled with an
  // older date than its _id (an audit backfill) is enforced once its _id passes the cutoff too.
  const baseFilter = {
    ...whereFilter(reference),
    [anchorField]: { $lt: cutoff },
    [reference.path]: { $exists: true, $nin: [null, DELETED_USER_ID, DELETED_USER_OBJECT_ID] },
  };
  const upperId = mongoose.Types.ObjectId.createFromTime(Math.floor(cutoff.getTime() / 1000));
  const collection = mongoose.model(model).collection;
  let lowerId: mongoose.mongo.ObjectId | null = null;
  for (;;) {
    if (Date.now() >= options.deadline) return false;
    const idRange = lowerId ? { $lt: upperId, $gt: lowerId } : { $lt: upperId };
    const page: StoredDocument[] = await collection
      .find(
        { ...baseFilter, _id: idRange },
        { projection: { _id: 1, [reference.path]: 1 }, maxTimeMS: QUERY_MAX_TIME_MS }
      )
      .sort({ _id: 1 })
      .limit(PAGE_SIZE)
      .toArray();
    if (page.length === 0) return true;
    lowerId = page[page.length - 1]._id;

    const named = page.flatMap(document => {
      const value = valueAt(document, reference.path);
      const id = accountId(value);
      return id ? [{ document, value, id }] : [];
    });
    const living = named.length ? await options.existingUserIds(named.map(entry => entry.id)) : new Set<string>();
    const erased = named.filter(entry => !living.has(String(entry.id)));
    result.heldByLivingAccount += named.length - erased.length;
    result.expired += erased.length;
    if (options.mode !== 'enforce' || erased.length === 0) continue;

    // Rechecks the value and the condition, so a write never lands on a document that changed under it.
    const operations: mongoose.mongo.AnyBulkWriteOperation<mongoose.mongo.Document>[] = erased.map(
      ({ document, value }) => ({
        updateOne: {
          filter: {
            _id: document._id,
            ...whereFilter(reference),
            [reference.path]: value,
            [anchorField]: { $lt: cutoff },
          },
          update: anonymizeUpdate(target, document, value),
        },
      })
    );
    try {
      const written = await collection.bulkWrite(operations, { ordered: false });
      result.anonymized += written.modifiedCount;
    } catch (error) {
      if (error instanceof mongoose.mongo.MongoBulkWriteError) result.anonymized += error.result?.modifiedCount ?? 0;
      throw error;
    }
  }
}

/**
 * Anonymizes the references that registry `retain` entries keep after an erasure, once their policy
 * period has ended. A reference is enforced only when the account it names no longer exists: a
 * living account's records are not held under the retention reason, so their period has not started.
 * In `shadow` mode it counts what it would anonymize and writes nothing.
 */
export async function enforceRetention(options: RetentionEnforcementOptions): Promise<RetentionEnforcementResult> {
  const now = options.now ?? new Date();
  const deadline = options.deadline ?? Number.POSITIVE_INFINITY;
  const existingUserIds = options.existingUserIds ?? defaultExistingUserIds;
  const plan = planRetention(now, options.registry, options.anchorFields);
  const outcome: RetentionEnforcementResult = {
    mode: options.mode,
    targets: [],
    gaps: plan.gaps,
    failures: [],
    incomplete: false,
  };
  // Starts at a different target each day, so a deadline never starves the same tail of the list.
  const start = plan.targets.length ? Math.floor(now.getTime() / DAY_MS) % plan.targets.length : 0;
  const ordered = [...plan.targets.slice(start), ...plan.targets.slice(0, start)];
  for (const target of ordered) {
    const result: RetentionTargetResult = {
      model: target.model,
      path: target.reference.path,
      expired: 0,
      heldByLivingAccount: 0,
      anonymized: 0,
    };
    try {
      const complete = await enforceTarget(target, { mode: options.mode, deadline, existingUserIds }, result);
      outcome.targets.push(result);
      if (!complete) {
        outcome.incomplete = true;
        break;
      }
    } catch (error) {
      outcome.targets.push(result);
      outcome.failures.push({ model: target.model, path: target.reference.path, error });
    }
  }
  return outcome;
}
