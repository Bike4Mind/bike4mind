import type {
  AccessContext,
  IAdminSettingsRepository,
  IDataLakeDocument,
  IDataLakeProposalRepository,
  IEmailPreferencesRepository,
  ILakeDigestClaimRepository,
  ILakeDigestSubscription,
  ILakeDigestSubscriptionRepository,
  IUserRepository,
  LakeDigestRecipient,
  LakeFeedCursor,
  LakeFeedFileAddedItem,
} from '@bike4mind/common';
import { decodeLakeFeedCursor } from '@bike4mind/common';
import { assertLakeAccessWithGrantsById } from './assertLakeAccess';
import { listLakeFeed, type ListLakeFeedAdapters } from './listLakeFeed';
import { canManageLake, type LakeGrant } from './manageRule';
import {
  renderLakeDigestEmail,
  type LakeDigestEmail,
  type LakeDigestEmailInput,
  type LakeDigestFile,
  type LakeDigestSection,
} from './renderLakeDigestEmail';

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

/** The newest `windowEnd` trails now, so a join event written a moment ago is never half-visible. */
export const LAKE_DIGEST_WINDOW_LAG_MS = 5 * MINUTE_MS;
/** A daily subscription that missed days is caught up once, never further back than this. */
export const LAKE_DIGEST_MAX_CATCH_UP_MS = 7 * DAY_MS;
/** The same catch-up limit for a weekly subscription, whose slice is a week wide. */
export const LAKE_DIGEST_MAX_WEEKLY_CATCH_UP_MS = 14 * DAY_MS;
/** A weekly subscription not served on a Monday is due again once it has gone this long uncovered. */
export const LAKE_DIGEST_WEEKLY_OVERDUE_MS = 8 * DAY_MS;
export const LAKE_DIGEST_FEED_PAGE_SIZE = 50;
export const LAKE_DIGEST_MAX_FEED_PAGES = 4;
export const LAKE_DIGEST_DEFAULT_BUDGET_MS = 8 * MINUTE_MS;

const RECIPIENT_CHUNK = 500;

type AccessDb = Parameters<typeof assertLakeAccessWithGrantsById>[2]['db'];

type Logger = {
  info: (message: string, meta?: unknown) => void;
  warn: (message: string, meta?: unknown) => void;
  error: (message: string, meta?: unknown) => void;
};

export interface RunLakeDigestDeps {
  db: {
    subscriptions: Pick<ILakeDigestSubscriptionRepository, 'listAll' | 'recordProcessed'>;
    claims: Pick<ILakeDigestClaimRepository, 'claim' | 'release'>;
    users: Pick<IUserRepository, 'findDigestRecipientsByIds'>;
    emailPreferences: Pick<IEmailPreferencesRepository, 'findGloballyUnsubscribedEmails'>;
    dataLakes: AccessDb['dataLakes'];
    dataLakeAccessGrants: NonNullable<AccessDb['dataLakeAccessGrants']>;
    settings: Pick<IAdminSettingsRepository, 'getSettingsValue'>;
    feed: ListLakeFeedAdapters['db'];
    proposals: Pick<IDataLakeProposalRepository, 'countPendingByLakes'>;
  };
  /** Builds the user's member-reach access context once; it is reused for every lake. */
  buildAccessContext: (recipient: LakeDigestRecipient) => Promise<AccessContext>;
  signUnsubscribeToken: (userId: string, lakeId: string) => string;
  mailer: {
    sendEmail: (to: string, mail: LakeDigestEmail) => Promise<unknown>;
  };
  appUrl: string;
  logger?: Logger;
  now?: () => Date;
  /** Users are not started once this much time has passed since the run began. */
  budgetMs?: number;
}

export interface LakeDigestRunSummary {
  users: number;
  /** Users who got an email. */
  sent: number;
  /** Users with nothing to send, or who could not be mailed. */
  skipped: number;
  /** Users with any failure; one who was sent an email and had another lake fail counts here too. */
  failed: number;
  /** Users not reached before the time budget ran out. */
  deferred: number;
  sections: number;
}

type FeedRead = { ok: true; items: LakeFeedFileAddedItem[]; oldestReadAt: number; capped: boolean } | { ok: false };

type SubOutcome =
  | {
      kind: 'section';
      section: Omit<LakeDigestSection, 'unsubscribeToken'>;
      lake: IDataLakeDocument;
      grants: LakeGrant[];
    }
  | { kind: 'empty' }
  | { kind: 'skip' }
  | { kind: 'error' };

const startOfSlice = (sub: ILakeDigestSubscription, windowEnd: number): number =>
  Math.max(
    new Date(sub.coveredThrough).getTime(),
    windowEnd - (sub.cadence === 'weekly' ? LAKE_DIGEST_MAX_WEEKLY_CATCH_UP_MS : LAKE_DIGEST_MAX_CATCH_UP_MS)
  );

/** Daily rows are always due. A weekly row is due on a UTC Monday, or when a missed Monday left it uncovered too long. */
const isDue = (sub: ILakeDigestSubscription, startedAt: Date): boolean =>
  sub.cadence === 'daily' ||
  (sub.cadence === 'weekly' &&
    (startedAt.getUTCDay() === 1 ||
      startedAt.getTime() - new Date(sub.coveredThrough).getTime() >= LAKE_DIGEST_WEEKLY_OVERDUE_MS));

const lastProcessed = (subs: ILakeDigestSubscription[]): number =>
  Math.min(...subs.map(sub => (sub.lastProcessedAt ? new Date(sub.lastProcessedAt).getTime() : -Infinity)));

/**
 * The lake digest: one email per subscribed user, a section per lake that gained files. Daily
 * subscriptions are served every run and weekly ones on Mondays, all under the one daily claim.
 *
 * Access is checked per lake at send time as a member and a failure only skips that section, so a
 * transient fault delays items to the next run and never removes a subscription. A subscription's
 * `coveredThrough` moves to the run's `windowEnd` only after its lake was read and either the
 * email was accepted or the window held nothing. Per-user failures are logged and do not stop the run.
 */
export async function runLakeDigest(deps: RunLakeDigestDeps): Promise<LakeDigestRunSummary> {
  const { db, logger } = deps;
  const clock = deps.now ?? (() => new Date());
  const startedAt = clock();
  const windowEnd = startedAt.getTime() - LAKE_DIGEST_WINDOW_LAG_MS;
  const periodKey = startedAt.toISOString().slice(0, 10);
  const budgetMs = deps.budgetMs ?? LAKE_DIGEST_DEFAULT_BUDGET_MS;
  const summary: LakeDigestRunSummary = { users: 0, sent: 0, skipped: 0, failed: 0, deferred: 0, sections: 0 };

  const byUser = new Map<string, ILakeDigestSubscription[]>();
  for (const sub of await db.subscriptions.listAll()) {
    if (!isDue(sub, startedAt)) continue;
    const rows = byUser.get(sub.userId);
    if (rows) rows.push(sub);
    else byUser.set(sub.userId, [sub]);
  }
  const queue = [...byUser.entries()].sort(
    ([aId, a], [bId, b]) => lastProcessed(a) - lastProcessed(b) || (aId < bId ? -1 : aId > bId ? 1 : 0)
  );
  summary.users = queue.length;

  const recipients = new Map<string, LakeDigestRecipient>();
  for (let i = 0; i < queue.length; i += RECIPIENT_CHUNK) {
    const ids = queue.slice(i, i + RECIPIENT_CHUNK).map(([userId]) => userId);
    for (const recipient of await db.users.findDigestRecipientsByIds(ids)) recipients.set(recipient.id, recipient);
  }
  const optedOut = new Set<string>();
  const addresses = [...recipients.values()].map(r => r.email);
  for (let i = 0; i < addresses.length; i += RECIPIENT_CHUNK) {
    for (const email of await db.emailPreferences.findGloballyUnsubscribedEmails(
      addresses.slice(i, i + RECIPIENT_CHUNK)
    )) {
      optedOut.add(email.toLowerCase());
    }
  }

  // The widest window any reachable subscription needs, so each lake's feed is read once per run.
  const lakeWindowStart = new Map<string, number>();
  for (const [userId, subs] of queue) {
    const recipient = recipients.get(userId);
    if (!recipient || optedOut.has(recipient.email.toLowerCase())) continue;
    for (const sub of subs) {
      const start = startOfSlice(sub, windowEnd);
      const seen = lakeWindowStart.get(sub.dataLakeId);
      if (seen === undefined || start < seen) lakeWindowStart.set(sub.dataLakeId, start);
    }
  }

  const feedReads = new Map<string, Promise<FeedRead>>();
  const readFeed = (lake: IDataLakeDocument, grants: LakeGrant[], viewer: AccessContext): Promise<FeedRead> => {
    const cached = feedReads.get(lake.id);
    if (cached) return cached;
    const read = (async (): Promise<FeedRead> => {
      const windowStart = lakeWindowStart.get(lake.id) ?? windowEnd - LAKE_DIGEST_MAX_CATCH_UP_MS;
      const items: LakeFeedFileAddedItem[] = [];
      let before: LakeFeedCursor | undefined;
      let reachedWindowStart = false;
      let oldestReadAt = Infinity;
      for (let pageNo = 0; pageNo < LAKE_DIGEST_MAX_FEED_PAGES && !reachedWindowStart; pageNo++) {
        const page = await listLakeFeed(
          lake,
          { ctx: viewer, grants },
          { before, limit: LAKE_DIGEST_FEED_PAGE_SIZE },
          { db: db.feed },
          { projection: 'reader' }
        );
        for (const item of page.items) {
          const at = new Date(item.at).getTime();
          oldestReadAt = Math.min(oldestReadAt, at);
          if (at <= windowStart) reachedWindowStart = true;
          else if (item.kind === 'file_added') items.push(item);
        }
        before = page.hasMore && page.nextCursor ? decodeLakeFeedCursor(page.nextCursor) : undefined;
        if (page.hasMore && !before) throw new Error('feed returned an unreadable cursor');
        if (!before) {
          reachedWindowStart = true;
          oldestReadAt = -Infinity;
        }
      }
      return { ok: true, items, oldestReadAt, capped: !reachedWindowStart };
    })().catch((error: unknown): FeedRead => {
      logger?.warn('[lakeDigest] lake feed read failed', { lakeId: lake.id, error: String(error) });
      return { ok: false };
    });
    feedReads.set(lake.id, read);
    return read;
  };

  const settingReads = new Map<string, Promise<unknown>>();
  const settings = {
    getSettingsValue: ((name: string) => {
      const hit = settingReads.get(name);
      if (hit) return hit;
      const read = (db.settings.getSettingsValue as unknown as (key: string) => Promise<unknown>)(name);
      settingReads.set(name, read);
      read.catch(() => settingReads.delete(name));
      return read;
    }) as unknown as IAdminSettingsRepository['getSettingsValue'],
  };
  const accessDb: AccessDb = {
    dataLakes: db.dataLakes,
    dataLakeAccessGrants: db.dataLakeAccessGrants,
    settings,
  };

  const outcomeFor = async (sub: ILakeDigestSubscription, ctx: AccessContext): Promise<SubOutcome> => {
    let lake: IDataLakeDocument;
    let grants: LakeGrant[];
    try {
      ({ lake, grants } = await assertLakeAccessWithGrantsById(sub.dataLakeId, ctx, { db: accessDb, logger }));
    } catch {
      return { kind: 'skip' };
    }
    if (lake.status !== 'active') return { kind: 'skip' };

    const read = await readFeed(lake, grants, ctx);
    if (!read.ok) return { kind: 'error' };

    const start = startOfSlice(sub, windowEnd);
    if (start >= windowEnd) return { kind: 'empty' };
    const inWindow = read.items.filter(item => {
      const at = new Date(item.at).getTime();
      return at > start && at <= windowEnd;
    });
    const researchFoundCount = inWindow.filter(item => item.source?.foundByResearch).length;
    const files: LakeDigestFile[] = inWindow.map(item => ({
      fileName: item.fileName,
      ...(item.source?.host ? { host: item.source.host } : {}),
    }));
    const capped = read.capped && start < read.oldestReadAt;
    if (files.length === 0) return { kind: 'empty' };
    return {
      kind: 'section',
      section: {
        lakeId: lake.id,
        lakeName: lake.name,
        files,
        capped,
        researchFoundCount,
        ...(sub.cadence === 'weekly' ? { since: new Date(start) } : {}),
      },
      lake,
      grants,
    };
  };

  for (const [userId, subs] of queue) {
    const recipient = recipients.get(userId);
    if (!recipient || optedOut.has(recipient.email.toLowerCase())) {
      summary.skipped++;
      continue;
    }
    if (clock().getTime() - startedAt.getTime() >= budgetMs) {
      summary.deferred++;
      continue;
    }

    const advance = new Set<string>();
    let failed = false;
    let sent = false;
    let claimed = false;
    try {
      const ctx = await deps.buildAccessContext(recipient);
      const sections: Array<Extract<SubOutcome, { kind: 'section' }> & { lakeId: string }> = [];
      for (const sub of subs) {
        const outcome = await outcomeFor(sub, ctx);
        if (outcome.kind === 'empty') advance.add(sub.dataLakeId);
        else if (outcome.kind === 'error') failed = true;
        else if (outcome.kind === 'section') sections.push({ ...outcome, lakeId: sub.dataLakeId });
      }

      if (sections.length > 0) {
        const managed = sections.filter(s => canManageLake(s.lake, ctx, s.grants));
        if (managed.length > 0) {
          const counts = await db.proposals
            .countPendingByLakes(managed.map(s => s.lakeId))
            .catch((): Record<string, number> => ({}));
          for (const s of managed) {
            const count = counts[s.lakeId] ?? 0;
            if (count > 0) s.section.decisionsWaiting = count;
          }
        }

        claimed = await db.claims.claim(userId, periodKey);
        if (!claimed) {
          logger?.info('[lakeDigest] already claimed today; leaving the window for the next run', { userId });
        } else {
          const input: LakeDigestEmailInput = {
            appUrl: deps.appUrl,
            unsubscribeAllToken: deps.signUnsubscribeToken(userId, 'all'),
            sections: sections.map(s => ({
              ...s.section,
              unsubscribeToken: deps.signUnsubscribeToken(userId, s.lakeId),
            })),
          };
          const accepted = await deps.mailer.sendEmail(recipient.email, renderLakeDigestEmail(input));
          if (!accepted) throw new Error('digest email was not accepted');
          sent = true;
          for (const s of sections) advance.add(s.lakeId);
          summary.sections += sections.length;
        }
      }
    } catch (error) {
      failed = true;
      logger?.warn('[lakeDigest] user skipped', { userId, error: String(error) });
      if (claimed && !sent) {
        await db.claims.release(userId, periodKey).catch((releaseError: unknown) => {
          logger?.error('[lakeDigest] could not release claim', { userId, error: String(releaseError) });
        });
      }
    }

    const processedAt = clock();
    for (const sub of subs) {
      await db.subscriptions
        .recordProcessed(
          userId,
          sub.dataLakeId,
          processedAt,
          advance.has(sub.dataLakeId) ? new Date(windowEnd) : undefined
        )
        .catch((error: unknown) => {
          failed = true;
          logger?.error('[lakeDigest] could not record progress', {
            userId,
            lakeId: sub.dataLakeId,
            error: String(error),
          });
        });
    }

    if (sent) summary.sent++;
    if (failed) summary.failed++;
    else if (!sent) summary.skipped++;
  }

  if (summary.failed > 0) logger?.error('[lakeDigest] some digests were not sent', summary);
  else logger?.info('[lakeDigest] done', summary);
  return summary;
}
