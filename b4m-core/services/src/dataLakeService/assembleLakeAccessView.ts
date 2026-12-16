import type {
  IDataLakeAccessGrantDocument,
  IDataLakeAccessGrantRepository,
  IDataLakeDocument,
  ILakeAccessEventDocument,
  ILakeAccessEventRepository,
  IOrganizationRepository,
  ISpaceRepository,
  IUserRepository,
  LakeAccessChannel,
  LakeAccessGrantView,
  LakeAccessHistoryEntry,
  LakeAccessHistoryEntryWithAdminBypass,
  LakeAccessSurface,
  LakeAccessViewWithAdminBypass,
  LakeCandidateCapPressure,
  LakeGrantStatus,
  LakeSupersessionPressure,
} from '@bike4mind/common';
import { isUnreleasedPlatformLake, orgAclRowConfersMembership } from '@bike4mind/common';
import { normalizeId } from '@bike4mind/utils/normalizeId';

/** Default cap on audit events read for the history aggregation - see `historyTruncated`. */
export const LAKE_ACCESS_VIEW_HISTORY_LIMIT = 2000;

/**
 * Whether a grant is live at `now`. IDENTICAL boundary to the DB `buildActiveGrantFilter` and the
 * read gate: active when there is no expiry OR the expiry is strictly after `now`; expired the
 * instant `expiresAt <= now`. Kept in lockstep on purpose - a view that called a grant `active`
 * one tick after the gate began denying it would be exactly the "renders a stored row as live"
 * failure #1672 names.
 */
export function classifyGrantStatus(expiresAt: Date | null | undefined, now: Date): LakeGrantStatus {
  return expiresAt != null && expiresAt.getTime() <= now.getTime() ? 'expired' : 'active';
}

/**
 * The gate-based read paths (NOT explicit grant rows) that a lake exposes, derived purely from its
 * gate config. Tag/entitlement/org/public are resolved live on every request and never materialized,
 * so they belong here as channels rather than as membership rows. Order is stable (tag, entitlement,
 * org, public) so the export is deterministic. Holder counts are enriched later, only where cheap.
 */
export function deriveAccessChannels(
  lake: Pick<
    IDataLakeDocument,
    'organizationId' | 'requiredUserTag' | 'requiredEntitlement' | 'isPublic' | 'ownerKind' | 'releasedAt'
  >
): LakeAccessChannel[] {
  const channels: LakeAccessChannel[] = [];
  // Every gate-based read path is denied until release, so none of them is live yet.
  if (isUnreleasedPlatformLake(lake)) return channels;
  if (lake.requiredUserTag) channels.push({ kind: 'tag', value: lake.requiredUserTag });
  if (lake.requiredEntitlement) channels.push({ kind: 'entitlement', value: lake.requiredEntitlement });
  const orgId = normalizeId(lake.organizationId);
  if (orgId) channels.push({ kind: 'organization', value: orgId });
  if (lake.isPublic) channels.push({ kind: 'public' });
  return channels;
}

/**
 * Collapse raw per-call audit events into one row per principal: read count, first/last access, and
 * the distinct surfaces used. Events are grouped by the acting principal (kind + id), NOT by
 * `onBehalfOfUserId` - the acting identity is what "who read this" asks for; the on-behalf human is
 * carried through for display when a single principal has one. Pure over the event list.
 *
 * Sorted most-recently-active first so the busiest/most-recent readers head the compliance view.
 *
 * A ZERO ROW (`servedNothing`) counts toward `noResultCount`, the surfaces set and the first/last
 * dates, but NEVER toward `readCount`: it records a search of this lake that returned nothing, so
 * counting it as a read would report content leaving the lake when none did. The flag is read
 * directly rather than inferred from the returned counts, which a catalog-metadata browse row also
 * leaves at zero - see `ILakeAccessEvent.servedNothing`.
 */
export function aggregateAccessHistory(
  events: Pick<
    ILakeAccessEventDocument,
    'principalKind' | 'principalId' | 'onBehalfOfUserId' | 'surface' | 'createdAt' | 'servedNothing'
  >[]
): LakeAccessHistoryEntry[] {
  const byPrincipal = new Map<string, { entry: LakeAccessHistoryEntry; surfaces: Set<LakeAccessSurface> }>();
  for (const event of events) {
    const key = `${event.principalKind}:${event.principalId}`;
    const at = event.createdAt;
    const servedNothing = event.servedNothing === true;
    const acc = byPrincipal.get(key);
    if (!acc) {
      byPrincipal.set(key, {
        entry: {
          principalKind: event.principalKind,
          principalId: event.principalId,
          onBehalfOfUserId: event.onBehalfOfUserId,
          readCount: servedNothing ? 0 : 1,
          noResultCount: servedNothing ? 1 : 0,
          lastAccessedAt: at,
          firstAccessedAt: at,
          surfaces: [],
        },
        surfaces: new Set([event.surface]),
      });
      continue;
    }
    const { entry } = acc;
    if (servedNothing) entry.noResultCount += 1;
    else entry.readCount += 1;
    if (at.getTime() > entry.lastAccessedAt.getTime()) entry.lastAccessedAt = at;
    if (at.getTime() < entry.firstAccessedAt.getTime()) entry.firstAccessedAt = at;
    // Keep the first on-behalf human seen; a principal reading for several humans is rare and the
    // per-event trail retains the rest. Prefer any present value over an earlier undefined.
    if (!entry.onBehalfOfUserId && event.onBehalfOfUserId) entry.onBehalfOfUserId = event.onBehalfOfUserId;
    acc.surfaces.add(event.surface);
  }
  return Array.from(byPrincipal.values())
    .map(({ entry, surfaces }) => ({ ...entry, surfaces: Array.from(surfaces).sort() }))
    .sort((a, b) => b.lastAccessedAt.getTime() - a.lastAccessedAt.getTime());
}
/** Compute the additional bypass metric only with an explicit lake scope. */
export function aggregateLakeAccessHistory(
  events: Pick<
    ILakeAccessEventDocument,
    | 'principalKind'
    | 'principalId'
    | 'onBehalfOfUserId'
    | 'surface'
    | 'createdAt'
    | 'servedNothing'
    | 'adminBypassLakeIds'
  >[],
  lakeId: string
): LakeAccessHistoryEntryWithAdminBypass[] {
  if (typeof lakeId !== 'string' || !lakeId) throw new Error('A lake id is required to compute admin-bypass history');
  const bypassByPrincipal = new Map<string, number>();
  for (const event of events) {
    if (!event.adminBypassLakeIds?.includes(lakeId)) continue;
    const key = `${event.principalKind}:${event.principalId}`;
    bypassByPrincipal.set(key, (bypassByPrincipal.get(key) ?? 0) + 1);
  }
  return aggregateAccessHistory(events).map(entry => ({
    ...entry,
    adminBypassReadCount: bypassByPrincipal.get(`${entry.principalKind}:${entry.principalId}`) ?? 0,
  }));
}

/**
 * Project the per-event candidate-cap flag into the two counters + date the view publishes. Pure
 * over the same event list `aggregateAccessHistory` sees, so the numbers describe exactly the same
 * window.
 *
 * PRESENCE-BASED, not surface-filtered: a row raises `turnsWithSignal` iff it carries the field at
 * all, so a surface that starts reporting its own cap later is counted with no change here. An
 * absent field raises neither counter - see `ILakeAccessEvent.candidateCapReached` for why absent
 * must never be read as `false`.
 */
export function aggregateCandidateCapPressure(
  events: Pick<ILakeAccessEventDocument, 'candidateCapReached' | 'createdAt'>[]
): LakeCandidateCapPressure {
  const pressure: LakeCandidateCapPressure = { turnsWithSignal: 0, turnsAtCap: 0 };
  for (const event of events) {
    if (typeof event.candidateCapReached !== 'boolean') continue;
    pressure.turnsWithSignal += 1;
    if (!event.candidateCapReached) continue;
    pressure.turnsAtCap += 1;
    if (!pressure.lastAtCapAt || event.createdAt.getTime() > pressure.lastAtCapAt.getTime()) {
      pressure.lastAtCapAt = event.createdAt;
    }
  }
  return pressure;
}

/**
 * Project the per-event supersession-collapse count into the counters the view publishes. Pure over
 * the same event list `aggregateAccessHistory` sees, so the numbers describe exactly the same
 * window.
 *
 * PRESENCE-BASED, exactly as `aggregateCandidateCapPressure` above: a row raises `turnsWithSignal`
 * iff it carries the field at all, so a surface (or an admin setting) that starts reporting the
 * collapse later is counted with no change here. An absent field raises neither counter - see
 * `ILakeAccessEvent.filesSupersededCollapsed` for why absent must never be read as `0`.
 *
 * The validity guard has no counterpart in the sibling's plain boolean check, and it is load-bearing
 * because this projection SUMS: a `NaN` would poison `filesSuppressed` for the whole window and a
 * negative would silently decrement it. `record()` applies the same non-negative-integer rule and so
 * cannot persist either, which leaves only a row that reached the collection by another door - a
 * script, a migration, the raw driver. Keep the two rules in step; they are two halves of one
 * contract (see `ILakeAccessEvent.filesSupersededCollapsed`).
 */
export function aggregateSupersessionPressure(
  events: Pick<ILakeAccessEventDocument, 'filesSupersededCollapsed' | 'createdAt'>[]
): LakeSupersessionPressure {
  const pressure: LakeSupersessionPressure = { turnsWithSignal: 0, turnsWithSuppression: 0, filesSuppressed: 0 };
  for (const event of events) {
    const suppressed = event.filesSupersededCollapsed;
    if (typeof suppressed !== 'number' || !Number.isInteger(suppressed) || suppressed < 0) continue;
    pressure.turnsWithSignal += 1;
    if (!suppressed) continue;
    pressure.turnsWithSuppression += 1;
    pressure.filesSuppressed += suppressed;
    if (!pressure.lastSuppressedAt || event.createdAt.getTime() > pressure.lastSuppressedAt.getTime()) {
      pressure.lastSuppressedAt = event.createdAt;
    }
  }
  return pressure;
}

export interface AssembleLakeAccessViewAdapters {
  db: {
    dataLakeAccessGrants: Pick<IDataLakeAccessGrantRepository, 'listByLake'>;
    lakeAccessEvents: Pick<ILakeAccessEventRepository, 'listByLake'>;
    users: Pick<IUserRepository, 'findByIds'>;
    organizations: Pick<IOrganizationRepository, 'findById'>;
    /** Names for Space-principal grants. Absent -> a Space row renders without a name. */
    spaces?: Pick<ISpaceRepository, 'findById'>;
  };
  /** Cap on audit events read for the aggregation. Defaults to LAKE_ACCESS_VIEW_HISTORY_LIMIT. */
  historyLimit?: number;
  /** Injectable clock so grant-status resolution is deterministic in tests. Defaults to now. */
  now?: Date;
}

/**
 * A display name for a user, best-effort: real name, else username, else undefined. Deliberately
 * does NOT fall back to email: this view resolves arbitrary principal ids (a public/tag-gated lake
 * accumulates readers across tenants), and leaking an email as a "name" into a manager's export
 * would disclose a cross-tenant identity the manager was never meant to see. An unresolved user
 * shows as its opaque id, not its address.
 *
 * Same concern elsewhere: `lakeGrantWriteRule.ts`'s USER-principal carve-out, `keptPersonalLakeSharesNotifier.ts`.
 */
export const userDisplayName = (u: { name?: string; username?: string } | undefined): string | undefined =>
  u ? u.name || u.username || undefined : undefined;

/**
 * Assemble the owner-facing access & membership view (#1672) for one already-resolved, manage-gated
 * lake. Read-only: it never writes a grant or an event.
 *
 * Combines three sources into one exportable artifact:
 *  1. `grants`   - every persisted grant row (INCLUDING lapsed ones), each tagged active/expired at
 *                  read time so a revoked-by-expiry grant is never shown as live.
 *  2. `channels` - the gate-based read paths (tag/entitlement/org/public), resolved live, surfaced
 *                  as channels rather than fake rows. The org channel is enriched with a member count.
 *  3. `history`  - per-principal aggregation of the access-audit trail (#1663).
 *
 * The CALLER owns authorization: it must resolve the lake and confirm the actor can manage it
 * before calling this (the view exposes who-read-what, which is manager-only). This function assumes
 * that gate has already passed.
 */
export async function assembleLakeAccessView(
  lake: Pick<
    IDataLakeDocument,
    | 'id'
    | 'name'
    | 'organizationId'
    | 'requiredUserTag'
    | 'requiredEntitlement'
    | 'isPublic'
    | 'ownerKind'
    | 'releasedAt'
  >,
  { db, historyLimit = LAKE_ACCESS_VIEW_HISTORY_LIMIT, now = new Date() }: AssembleLakeAccessViewAdapters
): Promise<LakeAccessViewWithAdminBypass> {
  // All-grants read (no activeAsOf): the view must render lapsed rows too, tagging each active/expired.
  // One event MORE than the window, purely as a probe: fetching exactly `historyLimit` cannot
  // distinguish "this lake has exactly that many reads" from "there are more behind the window", and
  // captioning a COMPLETE audit trail as partial is the one thing a compliance surface must not do.
  // The extra row is sliced off below and never reaches the aggregates. Same technique, and the same
  // reasoning, as assembleLakeConfigHistory.
  const [grantRows, fetchedEvents] = await Promise.all([
    db.dataLakeAccessGrants.listByLake(lake.id),
    db.lakeAccessEvents.listByLake(lake.id, { limit: historyLimit + 1 }),
  ]);

  const historyTruncated = fetchedEvents.length > historyLimit;
  const events = historyTruncated ? fetchedEvents.slice(0, historyLimit) : fetchedEvents;

  const history = aggregateLakeAccessHistory(events, lake.id);
  // Same already-sliced window as the history above - a projection of rows already in hand, never
  // a second listByLake read.
  const candidateCapPressure = aggregateCandidateCapPressure(events);
  const supersessionPressure = aggregateSupersessionPressure(events);
  const channels = deriveAccessChannels(lake);

  // One batched name resolution across every user id the view references: user-principal grants,
  // every grant's granter, and user/on-behalf principals in the history.
  const userIds = new Set<string>();
  for (const g of grantRows) {
    if (g.principalType === 'user') userIds.add(g.principalId);
    if (g.grantedByUserId) userIds.add(g.grantedByUserId);
  }
  for (const h of history) {
    if (h.principalKind === 'user') userIds.add(h.principalId);
    if (h.onBehalfOfUserId) userIds.add(h.onBehalfOfUserId);
  }
  // A history row can carry a non-ObjectId principal/on-behalf id (a Slack id, an agent handle).
  // findByIds drops the id-invalid ones rather than throwing in convertId (which would 500 the whole
  // view); such principals simply render as their opaque id, the honest fallback.
  const users = userIds.size > 0 ? await db.users.findByIds(Array.from(userIds)) : [];
  const userNameById = new Map(users.map(u => [u.id, userDisplayName(u)]));

  // Org names for org-principal grants AND the org channel. Distinct set, one findById each (bounded
  // by how many orgs a lake references - normally 0 or 1). Also compute the org channel member count.
  const orgIds = new Set<string>();
  for (const g of grantRows) if (g.principalType === 'organization') orgIds.add(g.principalId);
  const orgChannel = channels.find(c => c.kind === 'organization');
  if (orgChannel?.value) orgIds.add(orgChannel.value);
  const orgById = new Map(
    await Promise.all(
      Array.from(orgIds).map(async id => [id, await db.organizations.findById(id).catch(() => null)] as const)
    )
  );

  // A deleted Space keeps its name here; its grants are removed with it, so this only covers a race.
  const spaceIds = Array.from(new Set(grantRows.filter(g => g.principalType === 'space').map(g => g.principalId)));
  const spaceNameById = new Map(
    db.spaces
      ? await Promise.all(
          spaceIds.map(async id => [id, (await db.spaces!.findById(id).catch(() => null))?.name] as const)
        )
      : []
  );

  if (orgChannel?.value) {
    const org = orgById.get(orgChannel.value);
    if (org) {
      orgChannel.label = org.name;
      // Members = the billing owner plus the users[] entries the gate would ADMIT, de-duplicated.
      // Counting the raw ACL would overstate the total by including share-only members the gate
      // denies, and an over-stated count is exactly the kind of false reassurance a compliance
      // reader cannot detect. `orgAclRowConfersMembership` is the shared in-memory twin of the DB
      // gate's own `$elemMatch` (`orgMembershipFilter`), so this count cannot drift from what
      // `findMembershipOrgIds` admits - the drift the shared predicate exists to prevent.
      const admitted = (org.users ?? []).filter(u => u.userId && orgAclRowConfersMembership(u));
      const memberIds = new Set<string>([org.userId, ...admitted.map(u => u.userId)].filter(Boolean));
      orgChannel.holderCount = memberIds.size;
    }
  }

  // When the audit read hit the cap, the per-row aggregates only cover the fetched window. Events
  // come back newest-first, so the oldest fetched event is the window's start - carried so a consumer
  // can qualify readCount/firstAccessedAt rather than present them as all-time. `historyTruncated` is
  // decided by the probe row above, so a complete trail of exactly `historyLimit` reads reports
  // untruncated and carries no window date.
  const windowStartsAt = historyTruncated ? events[events.length - 1]?.createdAt : undefined;

  const grants: LakeAccessGrantView[] = grantRows.map((g: IDataLakeAccessGrantDocument) => ({
    principalType: g.principalType,
    principalId: g.principalId,
    principalName:
      g.principalType === 'user'
        ? userNameById.get(g.principalId)
        : g.principalType === 'space'
          ? spaceNameById.get(g.principalId)
          : orgById.get(g.principalId)?.name,
    role: g.role,
    grantedByUserId: g.grantedByUserId,
    grantedByName: userNameById.get(g.grantedByUserId),
    grantedAt: g.createdAt,
    expiresAt: g.expiresAt ?? null,
    status: classifyGrantStatus(g.expiresAt, now),
  }));

  return {
    lakeId: lake.id,
    lakeName: lake.name,
    grants,
    channels,
    history: history.map(h => ({
      ...h,
      principalName: h.principalKind === 'user' ? userNameById.get(h.principalId) : undefined,
      onBehalfOfName: h.onBehalfOfUserId ? userNameById.get(h.onBehalfOfUserId) : undefined,
    })),
    historyTruncated,
    windowStartsAt,
    candidateCapPressure,
    supersessionPressure,
    generatedAt: now,
  };
}
