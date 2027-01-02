import '@bike4mind/server-utils/lib/settings/registerContributedSettings';
import { GoneException } from '@aws-sdk/client-apigatewaymanagementapi';
import {
  DataSubscribeRequestAction,
  Permission,
  canAdministerOrganization,
  canViewOrgMemberCredits,
  canViewOrgRoleDetails,
  hasAdminPermission,
  type IDataSubscriptionUpdateAction,
} from '@bike4mind/common';
import { z } from 'zod';
import {
  AdminSettings,
  ApiKey,
  AppFile,
  Artifact,
  ArtifactVersion,
  Connection,
  FabFile,
  findModelByCollectionName,
  Inbox,
  Invite,
  mongoose,
  Organization,
  Project,
  Quest,
  realtimeConnectionRepository,
  User,
} from '@bike4mind/database';
import { Session as SessionModel } from '@bike4mind/database/auth';
import { accessibleBy } from '@casl/mongoose';
import { Subscription } from '@bike4mind/server-utils/models/Subscription';
import { adminSettingsSubscriptionScope, inviteSubscriptionScope } from '@server/websocket/subscriptionScopes';
import { sendToConnection, withWebSocketContext } from '@bike4mind/server-utils/websocket/utils';
import { verifyWsSubscriberToken } from '@server/websocket/verifyWsAccessToken';
import { closeConnection } from '@bike4mind/server-utils/websocket/closeConnection';
import { BadRequestError, UnauthorizedError } from '@bike4mind/server-utils/utils/errors';
import crypto from 'crypto';
import pickBy from 'lodash/pickBy';
import ability from '@bike4mind/server-utils/auth/ability';
import { withSpaceReach } from '@bike4mind/server-utils/auth/spaceReach';
import { APIGatewayProxyWebsocketEventV2 } from 'aws-lambda';
import { Resource } from 'sst';
import { findWithheldFilterPaths, resolveFieldLimits } from './dataSubscribeFieldLimits';

const HARD_LIMIT = 200;

// Server-side ceiling (ms) on the one-time initial fetch. The filter is client-authored, so even
// with the operator allow-list on DataSubscribeRequestAction a badly-shaped-but-legal filter can
// be slow; this makes the database abort it instead of letting it pin a pooled connection for the
// whole Lambda timeout.
const INITIAL_FETCH_MAX_TIME_MS = 5_000;

/** Rows of the initial fetch sent to the client at once. */
const INITIAL_SEND_BATCH_SIZE = 50;

/** Best-effort extraction, for the notifySubscribeError call on a frame that failed to parse. */
function extractRawSubscriptionId(rawBody: unknown): string | undefined {
  if (typeof rawBody !== 'object' || rawBody === null) return undefined;
  const subscriptionId = (rawBody as Record<string, unknown>).subscriptionId;
  return typeof subscriptionId === 'string' ? subscriptionId : undefined;
}

/**
 * Notifies the client that its `subscribe_query` frame was refused, its session lookup failed, or
 * its initial fetch was aborted. None of these
 * throws an UnauthorizedError/JsonWebTokenError/ForbiddenError, so withWebSocketContext's status
 * code never reaches the client as a frame; without this, the caller sees silence and the surface
 * just never updates. Deliberately not used for auth failures - those keep their existing behavior.
 * Best-effort: a failure here must not mask the original error from withWebSocketContext's log.
 */
async function notifySubscribeError(
  connectionId: string,
  endpoint: string,
  subscriptionId: string | undefined,
  error: unknown
): Promise<void> {
  if (!subscriptionId) return;
  const message =
    error instanceof z.ZodError
      ? error.issues.map(issue => issue.message).join('; ')
      : error instanceof Error
        ? error.message
        : 'Internal server error';
  try {
    await sendToConnection(connectionId, endpoint, { action: 'data_subscribe_error', subscriptionId, error: message });
  } catch {
    // Best-effort notification only.
  }
}

// Adds a subscription for the given collection/query; the subscriber-fanout package
// handles the actual change-stream delivery. Query is scoped to the user's ability here
// so subscriber-fanout doesn't need to re-check access.
// Paths that remove access call rescopeUserSubscriptions so this scope is rebuilt.
export const func = withWebSocketContext<APIGatewayProxyWebsocketEventV2>(async (event, context, logger) => {
  const endpoint = Resource.websocket.managementEndpoint;
  const connectionId = event.requestContext.connectionId;
  const rawBody: unknown = JSON.parse(event.body ?? '');

  let parsedRequest;
  try {
    parsedRequest = DataSubscribeRequestAction.parse(rawBody);
  } catch (error) {
    await notifySubscribeError(connectionId, endpoint, extractRawSubscriptionId(rawBody), error);
    throw error;
  }

  const {
    accessToken,
    subscriptionId: clientSubscriberId,
    collectionName,
    query,
    fields,
    fetchInitialData,
    initialDataAfterSubscribe,
  } = parsedRequest;

  const user = await verifyWsSubscriberToken(accessToken);

  // A subscriber must hang off a live Connection row of the same user: a revoke marks the row ended
  // (realtimeConnectionRepository.endConnections), and that must not be undone by re-subscribing
  // on the still-open socket. Close it so the client reconnects through $connect instead.
  const connection = await Connection.findOne({ connectionId }, { userId: 1 }).lean();
  if (!connection || connection.userId !== user.id) {
    await closeConnection(connectionId, endpoint).catch(error =>
      logger.warn(`[dataSubscribeRequest] Failed to close unregistered connection ${connectionId}`, error)
    );
    throw new UnauthorizedError('Connection is not registered to this user');
  }

  // Space reach scopes the quest and session subscriptions to notebooks shared with the caller's Spaces.
  // Each Space path that ends access calls rescopeUserSubscriptions, so the reconnect rebuilds this scope.
  if (collectionName === Quest.collection.collectionName || collectionName === SessionModel.collection.collectionName) {
    await withSpaceReach(user);
  }
  const userAbility = ability(user);

  const requestedOrgId =
    collectionName === Organization.collection.collectionName && Object.keys(query).length === 1
      ? query._id
      : undefined;
  if (
    initialDataAfterSubscribe &&
    (collectionName !== Organization.collection.collectionName ||
      typeof requestedOrgId !== 'string' ||
      !mongoose.isValidObjectId(requestedOrgId) ||
      !fetchInitialData ||
      Object.keys(fields ?? {}).length > 0)
  ) {
    const error = new BadRequestError(
      'Initial data after subscription requires a single organization query, initial data and empty fields'
    );
    await notifySubscribeError(connectionId, endpoint, clientSubscriberId, error);
    throw error;
  }
  const subscribedOrg =
    typeof requestedOrgId === 'string' && mongoose.isValidObjectId(requestedOrgId)
      ? await Organization.findById(requestedOrgId)
      : null;
  const administersOrganization = !!subscribedOrg && canAdministerOrganization(user, subscribedOrg);
  const canViewMemberCredits = !!subscribedOrg && canViewOrgMemberCredits(user, subscribedOrg);
  const canViewRoleDetails = !!subscribedOrg && canViewOrgRoleDetails(user, subscribedOrg);

  // 'scope' limits the scope of the query, to only things you're allowed to see.
  // mostly it uses the accessibleBy function from the casl/mongoose package.  There
  // are some cases where a Model isn't handled by casl/mongoose, and we handle those
  // cases explicitly.
  let scope: mongoose.QueryFilter<unknown>;
  // Set only for the quests branch below - whether the single session this subscription's
  // `query.sessionId` names (the only shape the client actually sends, sessions.ts:598) belongs
  // to the caller. Determines whether resolveFieldLimits' owner-only exclusion applies.
  let isOwnQuestSession = false;
  if (collectionName === Quest.collection.collectionName) {
    const requestedSessionId = typeof query.sessionId === 'string' ? query.sessionId : undefined;
    // Built outside the try: only a failed lookup is reported to the client, not a failed access filter.
    const sessionFilter = accessibleBy(userAbility).ofType(SessionModel);
    let foundSessions;
    try {
      foundSessions = await SessionModel.find(sessionFilter, { _id: true, userId: true });
    } catch (error) {
      logger.warn('[dataSubscribeRequest] Session lookup failed', { userId: user.id, requestedSessionId, error });
      await notifySubscribeError(connectionId, endpoint, clientSubscriberId, error);
      throw error;
    }
    // Sessions without an id cannot scope a quest.
    const accessibleSessions = foundSessions.filter(s => s._id != null);
    const droppedCount = foundSessions.length - accessibleSessions.length;
    if (droppedCount > 0) {
      logger.warn('[dataSubscribeRequest] Skipped sessions without an _id', {
        userId: user.id,
        requestedSessionId,
        droppedCount,
      });
    }
    scope = { sessionId: { $in: accessibleSessions.map(s => s._id) } };
    isOwnQuestSession =
      !!requestedSessionId &&
      accessibleSessions.some(s => s._id.toString() === requestedSessionId && s.userId === user.id);
  } else if (collectionName === Invite.collection.collectionName) {
    const canShareProjectsQuery = accessibleBy(userAbility, Permission.share).ofType(Project);
    const shareableProjectIds = await Project.find(canShareProjectsQuery).distinct('_id');
    scope = inviteSubscriptionScope(
      user.email,
      shareableProjectIds.map(id => id.toString())
    );
  } else {
    // To make a collection subscribeable, add it to this scope mapping:
    scope = {
      [User.collection.collectionName]: { _id: user._id },
      [SessionModel.collection.collectionName]: accessibleBy(userAbility).ofType(SessionModel),
      [FabFile.collection.collectionName]: accessibleBy(userAbility).ofType(FabFile),
      [AdminSettings.collection.collectionName]: adminSettingsSubscriptionScope(
        accessibleBy(userAbility).ofType(AdminSettings)
      ),
      [Inbox.collection.collectionName]: { receiverId: user._id },
      [ApiKey.collection.collectionName]: accessibleBy(userAbility).ofType(ApiKey),
      [Organization.collection.collectionName]: accessibleBy(userAbility).ofType(Organization),
      [AppFile.collection.collectionName]: accessibleBy(userAbility).ofType(AppFile),
      [Project.collection.collectionName]: accessibleBy(userAbility).ofType(Project),
      [Subscription.collection.collectionName]: accessibleBy(userAbility).ofType(Subscription),
      [Artifact.collection.collectionName]: accessibleBy(userAbility).ofType(Artifact),
      [ArtifactVersion.collection.collectionName]: accessibleBy(userAbility).ofType(ArtifactVersion),
      // [DELETION-FOOTPRINT] premium-bob run doc: the reading screen live-subscribes to its
      // bob_runs doc by _id (issue #33). Owner-scoped so a user only sees their own runs. Literal
      // string because the model lives in the overlay (not importable here); `userId` is a String
      // field, so match the stringified id. This ownership rule (own runs only) MUST stay in sync
      // with the GET /api/premium-bob/runs/:id polling route's read check (assertCanReadRun) so the
      // poll can't leak what the socket wouldn't. Removed when Bob is extracted.
      ['bob_runs']: { userId: user._id.toString() },
    }[collectionName];
  }

  // scopedFields (built below) is persisted onto the QuerySubscription record a few lines down
  // as `fields`, which is what the separate subscriber-fanout service reads to build its own
  // change-stream projection - so this exclusion applies to live update/insert events fanout
  // relays, not just the one-time fetchInitialData query above.
  const fieldLimits = resolveFieldLimits(collectionName, {
    questCollectionName: Quest.collection.collectionName,
    sessionCollectionName: SessionModel.collection.collectionName,
    organizationCollectionName: Organization.collection.collectionName,
    inviteCollectionName: Invite.collection.collectionName,
    adminSettingsCollectionName: AdminSettings.collection.collectionName,
    isQuestOwner: isOwnQuestSession,
    isPlatformAdmin: !!user.isAdmin,
    administersOrganization,
    canViewMemberCredits,
    canViewRoleDetails,
    canManageSettings: hasAdminPermission(user, 'settings:manage'),
  });
  const withheldFilterPaths = findWithheldFilterPaths(query, fieldLimits);
  if (withheldFilterPaths.length) {
    const error = new Error(`Disallowed subscription filter: ${withheldFilterPaths.join(', ')}`);
    await notifySubscribeError(connectionId, endpoint, clientSubscriberId, error);
    throw error;
  }

  let scopedFields: undefined | Record<string, boolean | number> =
    (fields || fieldLimits) &&
    ({
      ...fields,
      ...fieldLimits,
      // fields is z.looseObject({}) (arbitrary caller-supplied keys), so the spread widens to an
      // index signature regardless of fieldLimits' own type - both sides are actually boolean/
      // number Mongo projection flags.
    } as Record<string, boolean | number>);

  if (scopedFields) {
    const inclusions = pickBy(scopedFields, v => v);
    if (Object.keys(inclusions).length) {
      const haveExclusions = Object.values(scopedFields).some(v => !v);
      if (haveExclusions) {
        // Mongo projections can't mix inclusion and exclusion keys. No current in-repo caller
        // sends inclusion fields for the quests collection (all pass fields: {}), so
        // fieldLimits' exclusions never meet an inclusion today - but the real callers live in
        // the overlay, so that can't be verified from here. Killing the whole subscription over
        // a caller's inclusion request would be a worse failure than just not honoring it, so
        // drop the inclusions and keep fieldLimits' exclusions (e.g. returnValue/error) instead.
        logger.warn(`[dataSubscribeRequest] Dropping inclusion fields mixed with exclusions for ${collectionName}`, {
          fields,
        });
        scopedFields = pickBy(scopedFields, v => !v);
      } else {
        scopedFields = {
          ...inclusions,
          deletedAt: true,
        };
      }
    }
  }

  if (!scope) {
    throw new Error(`Invalid collectionName: ${collectionName}`);
  }

  const collection = findModelByCollectionName(collectionName);
  if (!collection) {
    // Shouldn't happen, we'd already verified scope
    throw new Error(`Invalid collectionName: ${collectionName}`);
  }

  const scopedQuery = { $and: [query, scope] };
  const findPromise = collection
    .find(scopedQuery, scopedFields ?? undefined)
    .setOptions({ includeDeleted: true, limit: HARD_LIMIT, maxTimeMS: INITIAL_FETCH_MAX_TIME_MS });
  // The fanout matches this filter against raw documents, so it needs schema types even when the query never runs.
  let normalizedQuery: mongoose.QueryFilter<unknown>;
  try {
    normalizedQuery = findPromise.cast();
  } catch (error) {
    await notifySubscribeError(connectionId, endpoint, clientSubscriberId, error);
    throw error;
  }
  const subscriber = { endpoint, connectionId, clientId: clientSubscriberId };

  const assertConnectionStillRegistered = async () => {
    // A revoke can end the connection while this subscribe is in flight, after its own pull ran but
    // before this write landed. Re-read the row: if it is gone, back the entry out like the no-row
    // check above does. Both steps are best-effort so the close still runs and the caller always
    // gets the UnauthorizedError; the disconnect handler and the stale-subscriber pass sweep any leftover.
    if (!(await Connection.findOne({ connectionId }, { _id: 1 }).lean())) {
      await realtimeConnectionRepository
        .removeConnectionSubscribers(connectionId)
        .catch((error: unknown) =>
          logger.warn(`[dataSubscribeRequest] Failed to remove subscribers of ended connection ${connectionId}`, error)
        );
      await closeConnection(connectionId, endpoint).catch(error =>
        logger.warn(`[dataSubscribeRequest] Failed to close ended connection ${connectionId}`, error)
      );
      throw new UnauthorizedError('Connection is not registered to this user');
    }
  };

  const registerSubscriber = async () => {
    await assertConnectionStillRegistered();
    // scopedFields feeds this hash, so a subscription created before fieldLimits existed and one
    // created after hash to DIFFERENT queryIds - the fields write below is $setOnInsert only, so an
    // old subscription is never mutated in place with the new exclusion; a client that reconnects
    // (getting a fresh scopedFields) lands on a new document instead. This is what keeps
    // $setOnInsert safe here rather than leaving pre-deploy subscriptions permanently unredacted.
    // The gap is bounded by the connection's own lifetime, not by the deploy: API Gateway WebSocket
    // connections are forcibly closed after 10 minutes idle or 2 hours total, so every pre-deploy
    // subscriber reconnects (and re-hashes) well within a couple of hours regardless.
    // JSON hashes an ObjectId like its hex string and the stored query is $setOnInsert, so the constant
    // keeps a subscriber off a document saved with an uncast filter.
    const uniqueQuerySelector = crypto
      .createHash('sha256')
      .update('cast-filter')
      .update(JSON.stringify(collectionName))
      .update(JSON.stringify(normalizedQuery))
      .update(JSON.stringify(scopedFields))
      .digest('base64');

    await realtimeConnectionRepository.upsertSubscriber(
      { queryId: uniqueQuerySelector, collectionName, query: normalizedQuery, fields: scopedFields },
      subscriber
    );

    await assertConnectionStillRegistered();
  };

  if (fetchInitialData) {
    let results;
    try {
      results = await findPromise;
    } catch (error) {
      await notifySubscribeError(connectionId, endpoint, clientSubscriberId, error);
      throw error;
    }
    await assertConnectionStillRegistered();
    if (initialDataAfterSubscribe) {
      await registerSubscriber();
    }
    // The connection is re-checked before each batch after the first, which the checks above
    // cover. The rows of a batch are in flight together, so a check per row would stop no more.
    const sendingOutcomes: PromiseSettledResult<unknown>[] = [];
    for (let start = 0; start < results.length; start += INITIAL_SEND_BATCH_SIZE) {
      if (start > 0) await assertConnectionStillRegistered();
      const batch = results.slice(start, start + INITIAL_SEND_BATCH_SIZE).map(async r => {
        // toJSON declares the wire shape: sending serializes the ObjectId _id to its string.
        const payload = r.deletedAt
          ? { operationType: 'delete', data: { _id: String(r._id), id: r.id } }
          : { operationType: 'insert', data: r.toJSON<IDataSubscriptionUpdateAction['data']>() };
        return sendToConnection(connectionId, endpoint, {
          action: 'data_update',
          subscriptionId: clientSubscriberId,
          collectionName,
          ...payload,
        });
      });
      sendingOutcomes.push(...(await Promise.allSettled(batch)));
    }

    sendingOutcomes.forEach((outcome, i) => {
      if (outcome.status === 'rejected') {
        // DEBUG: Set to true to enable verbose WebSocket error logging
        const doVerbose = false;

        if (doVerbose) {
          const log = outcome.reason instanceof GoneException ? logger.info.bind(logger) : logger.error.bind(logger);
          log(`Failed to send update ${collectionName} ${i} to connection ${connectionId}: ${outcome.reason}`);
        }
      }
    });
  }

  if (initialDataAfterSubscribe) await assertConnectionStillRegistered();
  else await registerSubscriber();

  return { statusCode: 200 };
});
