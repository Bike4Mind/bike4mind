import { z } from 'zod';
import { DATA_LAKE_PRINCIPAL_TYPES } from '@bike4mind/common';
import { dataLakeService } from '@bike4mind/services';
import { FabFile, mongoose, withTransaction } from '@bike4mind/database';
import { findPersonalOrganizationIds, personalFilter, isSubjectOwnedPersonalLake } from '../users/purgeAccountContent';
import { findOrganizationFileIds } from '../users/purgeAccountFiles';
import { assertContributedRegistryValid, findUnclassifiedModels } from './registry/index';
import { normaliseEmail, type DataSubject } from './dataSubject';
import { valuesAt } from './documentPaths';
import {
  isNonNullCondition,
  isShadowedCollectionAlias,
  type DataHolder,
  type DataHolderRegistry,
  type UserReference,
} from './types';

/**
 * How the registry walks (subjectRecordExport.ts, subjectErasurePlan.ts) find and recognise a
 * person: the Mongo filter for a reference, the in-process re-match that every returned document
 * must pass, and the read itself. Shared so an export and an erasure plan agree on which documents
 * name the person.
 */

export {
  accountDataSubject,
  emailOnlyDataSubject,
  normaliseEmail,
  type AccountDataSubject,
  type DataSubject,
} from './dataSubject';
export type LeanDocument = Record<string, unknown> & { _id?: unknown };

// One registry query must not hold a walk: past this, the read fails instead of scanning on.
export const QUERY_MAX_TIME_MS = 60_000;
// Parent keys per `$in` batch when collecting `viaParent` children.
export const PARENT_KEY_BATCH = 500;
// Documents matched together, so the organization-file check reads its lakes and workspaces once per batch.
export const MATCH_BATCH = 200;

const MAX_TIME_MS_EXPIRED = 50;

/**
 * A query the server stopped for running past `maxTimeMS`. Anything else (a network failure, a
 * replica set election) fails the walk, so the job is retried rather than finished incomplete.
 */
export const isServerQueryFailure = (error: unknown): boolean =>
  error instanceof mongoose.mongo.MongoServerError && error.code === MAX_TIME_MS_EXPIRED;

/** Per `scope: 'personal'` reference, the ids of the documents it may match on this model. */
export type PersonalScope = ReadonlyMap<UserReference, ReadonlySet<string>>;

/**
 * A model registered in this process that the registry does not classify fails the walk loudly,
 * and so does an invalid contributed entry: this is the first-use check every walk goes through.
 */
export function assertEveryModelClassified(modelNames: readonly string[]): void {
  assertContributedRegistryValid();
  const unclassified = findUnclassifiedModels(modelNames);
  if (unclassified.length > 0) {
    throw new Error(`Data subject walk refused: unclassified models ${unclassified.join(', ')}`);
  }
}

export class SubjectMatcher {
  private lakeSnapshot: Promise<{ documents: LeanDocument[]; ownedIds: ReadonlySet<string> }> | undefined;
  private personalOrganizationIds: Promise<string[]> | undefined;
  private readonly emails: ReadonlySet<string>;

  constructor(
    readonly subject: DataSubject,
    private readonly session?: mongoose.ClientSession
  ) {
    this.emails = new Set(subject.emails.map(normaliseEmail).filter(email => email.length > 0));
  }

  /** Ownership and the exported body are read from one snapshot, including transferred-in lakes. */
  personalLakes(): Promise<{ documents: LeanDocument[]; ownedIds: ReadonlySet<string> }> {
    const userId = this.subject.userId;
    // Without an account the person owns no lake.
    if (!userId) return Promise.resolve({ documents: [], ownedIds: new Set<string>() });
    this.lakeSnapshot ??= withTransaction(async session => {
      const database = mongoose.connection.db;
      if (!database) throw new Error('Subject lake walk requires a connected database');
      const personal = await findPersonalOrganizationIds(userId, session);
      const active = { $or: [{ expiresAt: null }, { expiresAt: { $gt: new Date() } }] };
      const grantCollection = database.collection(mongoose.model('DataLakeAccessGrant').collection.name);
      const transferredGrants = await grantCollection
        .find({ ...active, principalType: 'user', principalId: userId, role: 'owner' }, { session })
        .maxTimeMS(QUERY_MAX_TIME_MS)
        .toArray();
      const transferred = transferredGrants.map(
        grant => new mongoose.Types.ObjectId(z.string().parse(grant.dataLakeId))
      );
      const documents: LeanDocument[] = await database
        .collection(mongoose.model('DataLake').collection.name)
        .find(
          {
            $or: [
              { createdByUserId: userId },
              { lastUpdatedByUserId: userId },
              { organizationId: { $in: personal } },
              { _id: { $in: transferred } },
            ],
          },
          { session }
        )
        .maxTimeMS(QUERY_MAX_TIME_MS)
        .toArray();
      const grants = documents.length
        ? await grantCollection
            .find({ ...active, dataLakeId: { $in: documents.map(document => String(document._id)) } }, { session })
            .maxTimeMS(QUERY_MAX_TIME_MS)
            .toArray()
        : [];
      const grantSchema = z.object({
        dataLakeId: z.string(),
        principalType: z.enum(DATA_LAKE_PRINCIPAL_TYPES),
        principalId: z.string(),
        role: z.enum(['owner', 'curator', 'reader']),
      });
      const parsed = grants.map(grant => grantSchema.parse(grant));
      const ownedIds = new Set<string>();
      const lakeSchema = z.object({
        createdByUserId: z.string(),
        organizationId: z.string().nullish(),
        ownerKind: z
          .literal('platform')
          .nullish()
          .transform(kind => kind ?? undefined),
      });
      for (const document of documents) {
        const lake = lakeSchema.parse(document);
        const owners = dataLakeService.resolveEffectiveOwnerIds(
          lake,
          parsed.filter(grant => grant.dataLakeId === String(document._id))
        );
        if (isSubjectOwnedPersonalLake(userId, lake.organizationId, owners, personal, lake.ownerKind))
          ownedIds.add(String(document._id));
      }
      return { documents, ownedIds };
    });
    return this.lakeSnapshot;
  }

  filterFor(reference: UserReference): Record<string, unknown> | null {
    const forms = this.storedForms(reference);
    return forms.length > 0 ? referenceFilter(reference, forms) : null;
  }

  private storedForms(reference: UserReference): unknown[] {
    if (reference.matchBy === 'email') {
      // Exact forms keep the query on the index: each address as written, trimmed and normalised. A
      // stored copy in some other mixed case is missed here; the `matches` re-match normalises both sides.
      const written = this.subject.emails.flatMap(email => [email, email.trim()]);
      return [...new Set([...written, ...this.emails])].filter(email => email.length > 0);
    }
    const { userId } = this.subject;
    if (!userId) return [];
    // A `Mixed` path is not cast by the schema and may hold either form.
    return mongoose.isObjectIdOrHexString(userId) ? [userId, new mongoose.Types.ObjectId(userId)] : [userId];
  }

  matches(document: LeanDocument, reference: UserReference): boolean {
    if (!valuesAt(document, reference.path).some(this.isSubject(reference))) return false;
    return Object.entries(reference.where ?? {}).every(([path, wanted]) => {
      const values = valuesAt(document, path);
      if (wanted === null) return values.every(value => value == null);
      if (isNonNullCondition(wanted)) return values.length > 0 && values.every(value => value != null);
      if (typeof wanted === 'boolean') return values.some(value => value === wanted);
      return values.some(value => String(value) === String(wanted));
    });
  }

  isSubject(reference: UserReference): (value: unknown) => boolean {
    if (reference.matchBy === 'email') {
      return value => typeof value === 'string' && this.emails.has(normaliseEmail(value));
    }
    const { userId } = this.subject;
    if (!userId) return () => false;
    return value => String(value) === userId;
  }

  /**
   * Ids of the documents each `scope: 'personal'` reference may match, selected with the account
   * purge's own predicate so the export, the erasure plan and the purge agree on what is the person's.
   * A server-stopped query is passed to `onQueryFailure` and leaves that reference with no ids (none
   * at all is safer than unknown ones); without the callback, and for any other error, it throws.
   */
  async personalDocumentIds(
    model: string,
    references: readonly UserReference[],
    onQueryFailure?: (path: string, error: unknown) => void
  ): Promise<PersonalScope> {
    const personal = new Map<UserReference, Set<string>>();
    const { userId } = this.subject;
    for (const reference of references) {
      if (reference.scope !== 'personal') continue;
      const ids = new Set<string>();
      personal.set(reference, ids);
      // Personal content is an account's own: without one, a personal reference matches nothing.
      if (!userId) continue;
      if (model === 'DataLake') {
        for (const id of (await this.personalLakes()).ownedIds) ids.add(id);
        continue;
      }
      const filter = this.filterFor(reference);
      if (!filter) continue;
      this.personalOrganizationIds ??= findPersonalOrganizationIds(userId, this.session);
      const scoped = {
        ...filter,
        ...personalFilter(userId, await this.personalOrganizationIds, reference.path),
      };
      // The raw collection, as the purge runs it: Mongoose would cast its `''` organization id.
      const cursor = mongoose
        .model(model)
        .collection.find(scoped, { projection: { _id: 1 }, session: this.session })
        .maxTimeMS(QUERY_MAX_TIME_MS);
      try {
        for await (const document of cursor) ids.add(String(document._id));
      } catch (error) {
        if (!onQueryFailure || !isServerQueryFailure(error)) throw error;
        ids.clear();
        onQueryFailure(reference.path, error);
      }
    }
    return personal;
  }

  /** Of the documents a personal reference matches, the FabFiles an organization keeps. */
  async organizationFileIds(
    model: string,
    documents: readonly LeanDocument[],
    references: readonly UserReference[],
    personal: PersonalScope
  ): Promise<ReadonlySet<string>> {
    const { userId } = this.subject;
    if (model !== FabFile.modelName || !userId) return new Set();
    const candidates = documents.filter(document =>
      references.some(
        reference =>
          reference.scope === 'personal' &&
          personal.get(reference)?.has(String(document._id)) &&
          this.matches(document, reference)
      )
    );
    if (candidates.length === 0) return new Set();
    return findOrganizationFileIds(
      candidates.map(document => FabFile.hydrate(document)),
      userId,
      await this.createdLakes()
    );
  }

  /**
   * The person's own lakes as this matcher first read them (`findOrganizationFileIds`). Each instance
   * snapshots on its first call, so a caller that must see them before an erasure clears their
   * creator reads this ahead of any write.
   */
  async createdLakes(): Promise<Parameters<typeof findOrganizationFileIds>[2]> {
    const { userId } = this.subject;
    const { documents } = await this.personalLakes();
    return documents
      .filter(document => String(document.createdByUserId) === userId)
      .map(document => ({ ...document, id: String(document._id) }) as never);
  }

  /**
   * The references that verifiably name this person on the document, whatever the query matched. A
   * `scope: 'personal'` reference matches only a document in `personal` and not in
   * `organizationFiles` (`organizationFileIds`); read the document whole when `readsWholeDocument`
   * says that check needs it.
   */
  matchingReferences(
    document: LeanDocument,
    references: readonly UserReference[],
    personal: PersonalScope = new Map(),
    organizationFiles: ReadonlySet<string> = new Set()
  ): UserReference[] {
    const id = String(document._id);
    return references.filter(
      reference =>
        (this.matches(document, reference) || (reference.scope === 'personal' && personal.get(reference)?.has(id))) &&
        (reference.scope !== 'personal' || (personal.get(reference)?.has(id) === true && !organizationFiles.has(id)))
    );
  }
}

/** A file's personal check reads its lake membership, so a projected read would misjudge it. */
export const readsWholeDocument = (model: string, references: readonly UserReference[]): boolean =>
  model === FabFile.modelName && references.some(reference => reference.scope === 'personal');

/**
 * Lean read through the model, so values are cast to the schema. `strictQuery: 'throw'` makes a path
 * the schema does not declare fail the read instead of being dropped from the filter, which would
 * match every document in the collection. Soft-deleted rows are read too: they are still stored, so
 * an export must include them and an erasure must reach them. `projection` (paths) keeps a walk
 * from holding whole documents it only needs to classify.
 */
export function readDocuments(
  model: string,
  filter: Record<string, unknown>,
  projection?: readonly string[],
  { session, includeHidden = false }: { session?: mongoose.ClientSession; includeHidden?: boolean } = {}
): AsyncIterable<LeanDocument> {
  const { schema } = mongoose.model(model);
  const query = mongoose
    .model(model)
    .find(filter, projection ? projectionOf(projection) : undefined)
    // includeTemporary: Session and Artifact hide temporary-session rows from reads; an export or
    // erasure must still reach them. A no-op option on every other model.
    .setOptions({ strictQuery: 'throw', includeDeleted: true, includeTemporary: true, ...(session ? { session } : {}) })
    .maxTimeMS(QUERY_MAX_TIME_MS);
  // Opt-in for the erasure plan only: `select: false` paths can still name the person, but the
  // export must not ship them (internal leases, callbacks), so it reads without this.
  const hidden =
    projection || !includeHidden
      ? []
      : Object.keys(schema.paths).filter(path => schema.path(path).options?.select === false);
  if (hidden.length > 0) query.select(hidden.map(path => `+${path}`).join(' '));
  return query.lean<LeanDocument[]>().cursor();
}

/** An inclusion projection; a path under another listed path is dropped, since Mongo refuses the pair. */
function projectionOf(paths: readonly string[]): Record<string, 1> {
  const unique = [...new Set(paths)];
  const kept = unique.filter(path => !unique.some(other => other !== path && path.startsWith(`${other}.`)));
  return Object.fromEntries(kept.map(path => [path, 1]));
}

/** Used for the initial query and for the conditional write that rechecks the same predicates. */
export function referenceFilter(reference: UserReference, storedValues: readonly unknown[]): Record<string, unknown> {
  const where = Object.fromEntries(
    Object.entries(reference.where ?? {}).map(([path, condition]) => [
      path,
      isNonNullCondition(condition) ? { $ne: null } : condition,
    ])
  );
  return { ...where, [reference.path]: { $in: storedValues } };
}

/** The paths a reference is matched by: its own and those its `where` reads. */
export const referencePathsOf = (reference: UserReference): string[] => [
  reference.path,
  ...Object.keys(reference.where ?? {}),
];

const isWalked = (holder: DataHolder): boolean =>
  holder.kind === 'subject' || holder.kind === 'holder' || holder.kind === 'viaParent';

const WALK_TIER: Partial<Record<DataHolder['kind'], number>> = { subject: 0, holder: 1, viaParent: 2 };

/**
 * The models a walk visits by tier (the subject's own record, holders, then `viaParent` children),
 * within a tier by `sizeOf` then name, with every `viaParent` child after its parent. Throws on a cycle.
 */
export function orderParentsFirst(registry: DataHolderRegistry, sizeOf: (model: string) => number = () => 0): string[] {
  const ordered: string[] = [];
  const visiting = new Set<string>();
  const visit = (model: string) => {
    if (ordered.includes(model)) return;
    if (visiting.has(model)) throw new Error(`Data holder registry has a viaParent cycle at "${model}"`);
    visiting.add(model);
    const holder = registry[model];
    if (holder?.kind === 'viaParent') visit(holder.parent);
    visiting.delete(model);
    ordered.push(model);
  };
  const walked = Object.entries(registry)
    .filter(([, holder]) => isWalked(holder) && !isShadowedCollectionAlias(holder, registry))
    .map(([model, holder]) => ({ model, tier: WALK_TIER[holder.kind] ?? 0, size: sizeOf(model) }))
    .sort((a, b) => a.tier - b.tier || a.size - b.size || a.model.localeCompare(b.model));
  for (const { model } of walked) visit(model);
  return ordered;
}

/** For each parent model, the parent fields its `viaParent` children match on (`_id` by default). */
export function parentKeyPaths(registry: DataHolderRegistry): Map<string, Set<string>> {
  const paths = new Map<string, Set<string>>();
  for (const holder of Object.values(registry)) {
    if (holder.kind !== 'viaParent') continue;
    const keys = paths.get(holder.parent) ?? new Set<string>();
    keys.add(holder.parentKey ?? '_id');
    paths.set(holder.parent, keys);
  }
  return paths;
}
