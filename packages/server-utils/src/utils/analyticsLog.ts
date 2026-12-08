import {
  IUserDocument,
  WithOrgRef,
  IOrganizationDocument,
  ICounterLog,
  OrganizationEvents,
  NotFoundError,
} from '@bike4mind/common';
import type mongoose from 'mongoose';
import type { Ability } from '@bike4mind/database/ability';
import { withTransaction } from '@bike4mind/database';
import { User } from '@bike4mind/database/models/auth/UserModel';
import { UserActivityCounter } from '@bike4mind/database/models/auth/UserActivityCounterModel';
import { Organization } from '@bike4mind/database/models/infra/admin/OrganizationModel';
import { CounterLog } from '@bike4mind/database/models/infra/ops/CounterLogModel';
import {
  incrementUserCounter,
  type AddUserCounterParameters,
} from '@bike4mind/services/countersService/incrementUserCounter';
import { Logger, type ILogger } from '@bike4mind/observability';
import { AnalyticsEventPayloads, isAnalyticsEvent } from '../types/analytics/index';
import { recordOrganizationAuditEventSafe } from './organizationAudit';

interface LogEventOptions {
  session?: mongoose.ClientSession;
  ability?: Ability;
  /** Trusted request principal, separate from the account whose analytics counters are updated. */
  organizationAuditActorUserId?: string;
}

/**
 * This is a generic function to log an event to the database.
 *
 * Throws on a failed write. A caller that only wants the event recorded as a
 * side effect - the common case - should use `logEventSafe` instead, so an
 * analytics outage cannot fail the operation it is describing.
 */
export async function logEvent(event: AnalyticsEventPayloads, options?: LogEventOptions): Promise<void> {
  if (
    event.type === OrganizationEvents.ADD_ORG_MEMBER ||
    event.type === OrganizationEvents.REMOVE_ORG_MEMBER ||
    event.type === OrganizationEvents.LEAVE_ORG
  ) {
    await recordOrganizationAuditEventSafe({
      organizationId: event.metadata.organizationId,
      actorUserId: options?.organizationAuditActorUserId ?? event.userId!,
      action: event.type === OrganizationEvents.ADD_ORG_MEMBER ? 'member.added' : 'member.removed',
      targetId: 'userId' in event.metadata ? event.metadata.userId : undefined,
    });
  }
  const ambientSession = (
    User.db?.base as unknown as {
      transactionAsyncLocalStorage?: { getStore(): { session?: mongoose.ClientSession } | undefined };
    }
  )?.transactionAsyncLocalStorage?.getStore()?.session;
  const existingSession = options?.session ?? ambientSession;
  const write = async (session: mongoose.ClientSession) => {
    // A real write to the same User row serializes counter insertion against hard deletion.
    // A read-only check permits a late producer to reintroduce personal counters after erasure.
    const admitted = await User.updateOne(
      { _id: event.userId, 'deletion.purgeStartedAt': null, 'accountFilePurge.startedAt': null },
      { $inc: { activityCounterWriteFence: 1 } },
      { session, runValidators: true }
    );
    if (admitted.matchedCount !== 1) throw new NotFoundError('User is unavailable for analytics');
    await incrementUserCounter(
      event.userId!,
      { action: event.type, metadata: event.metadata, increment: event.counterValue },
      {
        db: {
          users: {
            findByIdWithOrganization: async (userId: string) => {
              // The model is passed so the populate does not depend on Organization being registered elsewhere.
              const user = await User.findById(userId)
                .populate<{ organizationId: IOrganizationDocument }>({
                  path: 'organizationId',
                  model: Organization,
                })
                .session(session);
              if (!user) return null;
              const userObj = user.toObject();
              return {
                ...userObj,
                organizationId: userObj.organizationId || { _id: '', name: '' },
              } as unknown as WithOrgRef<IUserDocument>;
            },
          },
          userActivityCounters: {
            upsertByUserIdAndAction: async (
              userId: string,
              action: string,
              data: Partial<AddUserCounterParameters>
            ) => {
              // Build update operations
              const updateOps: { $inc: { count: number }; $addToSet?: { tags: string } } = {
                $inc: { count: data.increment ?? 1 },
              };

              // For modal/banner-related actions, add modal ID to tags for tracking specific modals
              const isModalAction =
                action === 'Modal Viewed' || action === 'Modal Agreed To' || action === 'Banner Viewed';
              const modalId = data.metadata?.id;

              if (isModalAction && modalId && typeof modalId === 'string') {
                // Use $addToSet to add modal ID to tags array without duplicates
                updateOps.$addToSet = { tags: modalId };
              }

              // Note: Do NOT spread accessibleBy() into an upsert filter alongside explicit userId.
              // CASL's ownDocumentPermission adds { userId } which duplicates the explicit userId,
              // causing MongoDB error 54 "path 'userId' is matched twice" on insert (new users).
              const query = UserActivityCounter.updateOne(
                {
                  userId,
                  action,
                },
                updateOps,
                { upsert: true }
              );

              query.session(session);

              return query;
            },
          },
          counterLogs: {
            create: async (counter: ICounterLog) => {
              const [created] = await CounterLog.create([counter], { session });
              return created;
            },
          },
        },
        fn: {
          isValidCounterEvent: isAnalyticsEvent,
        },
      }
    );
  };
  // Join explicit/ambient transactions; nesting one would let counters escape an outer rollback.
  // Standalone analytics gets the existing retrying transaction wrapper for write conflicts.
  if (existingSession?.inTransaction()) await write(existingSession);
  else if (existingSession) await existingSession.withTransaction(() => write(existingSession));
  else await withTransaction(write);
}

/**
 * Fire-and-forget wrapper: logs failures, never throws.
 *
 * Use this from any route that logs an event AFTER its mutation has already
 * committed. Awaiting a bare `logEvent` there turns an analytics-write failure
 * into a 5xx for an operation that actually succeeded, which reads as retryable
 * to a client - so the retry re-runs a mutation that already happened, and
 * either duplicates it or fails against the state the first call left behind.
 *
 * Falls back to the global Logger so a failure is still recorded when no request
 * logger is threaded through. `context` (e.g. the affected record's id) is
 * appended to the failure line; the event payload itself is never logged.
 */
export async function logEventSafe(
  event: AnalyticsEventPayloads,
  options?: LogEventOptions,
  logger?: Pick<ILogger, 'error'>,
  context?: string
): Promise<void> {
  try {
    await logEvent(event, options);
  } catch (error) {
    const message = `Failed to log analytics event ${event.type}${context ? ` for ${context}` : ''}; continuing`;
    if (logger) logger.error(message, error);
    else Logger.error(message, { error });
  }
}
