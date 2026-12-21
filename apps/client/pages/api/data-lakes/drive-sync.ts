import { refuseMcpKeyLakeJoin } from '@server/dataLakes/mcpKeyLakeJoin';
import { baseApi } from '@server/middlewares/baseApi';
import { DATA_LAKE_WRITE_SCOPES } from '@bike4mind/server-utils/dataLakes/dataLakeScopes';
import { requireFeatureEnabled } from '@bike4mind/server-utils/middlewares/featureFlag';
import { dataLakeRepository, orgGoogleDriveConnectionRepository, User } from '@bike4mind/database';
import { acceptsConnectorContent, isLakeIngestable } from '@bike4mind/common';
import { authorizeLakeConnectorAccess } from '@bike4mind/server-utils/dataLakes/authorizeLakeConnectorAccess';
import { assertLakePlanAllowed } from '@server/entitlements/lakePlanGate';
import { withConnectionId, withLakeConnectorClaim } from '@bike4mind/server-utils/dataLakes/assertLakeConnectorFree';
import {
  isValidDriveFolderId,
  createDriveClient,
  getFolderAccess,
  probeConnectedFolder,
  UNREACHABLE_FOLDER_MESSAGES,
  REJECTED_DRIVE_TOKEN_MESSAGE,
  type FolderAccess,
} from '@bike4mind/server-utils/integrations/google/drive/driveClient';
import {
  getValidUserDriveAccessToken,
  isTerminalDriveGrantError,
} from '@bike4mind/server-utils/integrations/google/drive/common';
import { decryptToken } from '@bike4mind/server-utils/security/tokenEncryption';
import { isEncrypted } from '@bike4mind/server-utils/security/secretEncryption';
import {
  BadRequestError,
  ForbiddenError,
  InternalServerError,
  NotFoundError,
  TooManyRequestsError,
} from '@bike4mind/server-utils/utils/errors';
import { sendToQueue } from '@bike4mind/server-utils/utils/sqs';
import { Request } from 'express';
import { Resource } from 'sst';
import { z } from 'zod';

const Body = z.object({
  dataLakeId: z.string(),
  driveFolderId: z.string(),
  folderName: z.string().optional(),
});

/**
 * Read the connecting user's Drive refresh token, failing fast if it is missing, not encrypted, or
 * unreadable, so we never persist a connection that cannot actually sync. This is also the isEncrypted
 * guard the model relies on (crypto is not reachable from packages/database).
 *
 * An ORG connection stores the result as its OWN durable credential - copied verbatim (already
 * encrypted at rest with the same key/scheme), so ingest survives the user later disconnecting their
 * personal Drive or leaving the org (see getValidConnectionDriveAccessToken). A PERSONAL connection
 * stores nothing and syncs on the user's live grant, so the user's own profile disconnect ends it;
 * the check still runs there because a grant without offline access could never poll.
 */
async function readUserDriveCredential(userId: string): Promise<string> {
  const user = await User.findById(userId, 'googleDrive');
  const encryptedRefresh = user?.googleDrive?.refreshToken;
  if (!encryptedRefresh) {
    throw new BadRequestError(
      'Connect your Google Drive before connecting a folder (reconnect to grant offline access).'
    );
  }
  if (!isEncrypted(encryptedRefresh)) {
    throw new BadRequestError(
      'Your Google Drive credential is not stored securely - reconnect Google Drive and try again.'
    );
  }
  try {
    if (!decryptToken(encryptedRefresh)) throw new Error('empty credential');
  } catch {
    throw new BadRequestError('Your Google Drive credential is unreadable - reconnect Google Drive and try again.');
  }
  return encryptedRefresh;
}

type DriveClient = ReturnType<typeof createDriveClient>;

/**
 * The caller's own idle `connected` connection for this folder + lake, or null. A failed Re-sync parks
 * only this one: another manager's failure proves nothing about the stored grant, and a sync in flight
 * is left alone because its own probe reaches the same verdict.
 */
async function findOwnIdleConnection(req: Request, driveFolderId: string, dataLakeId: string) {
  const connection = await orgGoogleDriveConnectionRepository.findByDriveFolderId(driveFolderId);
  if (
    !connection ||
    connection.targetDataLakeId !== dataLakeId ||
    connection.connectedBy !== req.user.id ||
    connection.status !== 'connected' ||
    connection.disconnectRequestedAt
  ) {
    return null;
  }
  return connection;
}

/**
 * Probe the folder as the caller. An `unauthorized` answer (a 401, or a revoked-scope 403 -
 * isDriveAuthError) is Drive rejecting the cached token, which a grant revoked at
 * Google does well before the stored expiresAt, so it is retried once through a forced refresh and
 * Google's invalid_grant decides. A terminal grant failure parks the caller's own connection in
 * credential_error (so its card offers Reconnect instead of reading Connected) and rethrows as a 400.
 *
 * The ingest worker's probe (driveLakeIngest.ts, probeFolder + stopOnRevokedGrant) retries the same
 * rejection the same way: keep the two policies in sync.
 */
async function getFolderAccessAsUser(
  req: Request,
  driveFolderId: string,
  dataLakeId: string
): Promise<{ userDrive: DriveClient; folderAccess: Exclude<FolderAccess, { reason: 'unauthorized' }> }> {
  const failOnTerminalGrant = async (e: unknown): Promise<never> => {
    if (isTerminalDriveGrantError(e)) {
      await markOwnConnectionCredentialError(
        req,
        driveFolderId,
        dataLakeId,
        e instanceof Error ? e.message : String(e)
      );
    }
    throw e;
  };

  for (const forceRefresh of [false, true]) {
    const accessToken = await getValidUserDriveAccessToken(req.user.id, { forceRefresh }).catch(failOnTerminalGrant);
    const userDrive = createDriveClient(accessToken);
    const folderAccess = await getFolderAccess(userDrive, driveFolderId);
    if (folderAccess.ok || folderAccess.reason !== 'unauthorized') return { userDrive, folderAccess };
  }
  // Even a token minted a moment ago is refused: only fresh consent fixes that.
  return failOnTerminalGrant(new BadRequestError(REJECTED_DRIVE_TOKEN_MESSAGE));
}

async function markOwnConnectionCredentialError(
  req: Request,
  driveFolderId: string,
  dataLakeId: string,
  lastError: string
): Promise<void> {
  try {
    const connection = await findOwnIdleConnection(req, driveFolderId, dataLakeId);
    if (!connection) return;
    await orgGoogleDriveConnectionRepository.updateHealth(connection.id, { status: 'credential_error', lastError });
  } catch (e) {
    // Best-effort: the caller still gets the reconnect error, and the next poll's refresh reaches the same verdict.
    req.logger.warn('Google Drive connect: could not mark a revoked grant for reconnect', {
      error: e instanceof Error ? e.message : String(e),
    });
  }
}

/**
 * A Re-sync of a folder that has gone fails the handler's getFolderAccess probe before any ingest runs, so nothing would
 * park the connection and its chip would read "Connected" until the next poll. Park it here, but only
 * on a definite verdict (probeConnectedFolder throws on anything transient).
 */
async function parkConnectionIfFolderGone(
  req: Request,
  userDrive: DriveClient,
  driveFolderId: string,
  dataLakeId: string
): Promise<void> {
  const connection = await findOwnIdleConnection(req, driveFolderId, dataLakeId);
  if (!connection) return;
  try {
    const reachability = await probeConnectedFolder(userDrive, driveFolderId);
    if (reachability.reachable) return;
    await orgGoogleDriveConnectionRepository.updateHealth(connection.id, {
      status: 'needs_reconnect',
      lastError: UNREACHABLE_FOLDER_MESSAGES[reachability.reason],
    });
  } catch (e) {
    // Best-effort: the caller still gets the 403 below, and the next poll's ingest probe retries.
    req.logger.warn('Google Drive connect: could not mark an unreachable folder for reconnect', {
      error: e instanceof Error ? e.message : String(e),
    });
  }
}

/**
 * Connect a Google Drive folder to a data lake and enqueue a background ingest (#1589).
 *
 * Creates (or refreshes) the OrgGoogleDriveConnection binding and enqueues by connectionId (202).
 * On an org lake, binding an org-wide credential and globally claiming a Drive folder is an
 * org-administrative act, so this gates on `manageContent` (verifyOrgPermission), NOT merely the lake's
 * creator. On a personal lake the creator is the only one who may connect, and the connection keeps
 * no credential copy (see authorizeLakeConnectorAccess and readUserDriveCredential).
 */
const handler = baseApi({ requiredScopes: DATA_LAKE_WRITE_SCOPES })
  .use(requireFeatureEnabled('EnableDataLakes'))
  .post(async (req: Request, res) => {
    refuseMcpKeyLakeJoin(req.apiKeyInfo);
    const { dataLakeId, driveFolderId, folderName } = Body.parse(req.body);
    if (!isValidDriveFolderId(driveFolderId)) {
      throw new BadRequestError('driveFolderId is not a valid Drive folder id');
    }

    const lake = await dataLakeRepository.findById(dataLakeId);
    if (!lake) {
      throw new NotFoundError('Data lake not found');
    }
    // Org lake: owner/manager (or platform admin) only - not the lake creator. Personal lake: its
    // creator only. See the handler note.
    const owner = await authorizeLakeConnectorAccess(req.user, lake);
    await assertLakePlanAllowed(req, owner.kind === 'organization' ? owner.organizationId : undefined);

    // Gated AFTER the authorization so the status is not readable by a non-member, and before the
    // credential capture so a refused connect costs no Drive calls. Without this the connect door
    // would hand an archived lake an `enabled: true` connection - the poll would enqueue it forever
    // (dropped every time by the ingest guard) and the UI would toast a sync that never happens.
    if (!isLakeIngestable(lake.status)) {
      throw new BadRequestError(`Cannot connect a Drive folder to a data lake in '${lake.status}' status`);
    }

    // Same placement rationale as the status gate above: after the authorization so a non-member
    // cannot probe a lake's origin, and before readUserDriveCredential so a refused connect costs no
    // Drive calls. Binding does NOT flip origin - an automatic flip would walk straight through the
    // guard it exists to trip, so the owner declares the lake connector-fed first and that
    // declaration is the consent.
    if (!acceptsConnectorContent(lake.origin)) {
      throw new BadRequestError(
        `"${lake.name}" is curated. Change its origin to connector-fed in the lake's settings before connecting a Drive folder.`
      );
    }

    const userCredential = await readUserDriveCredential(req.user.id);
    const oauthRefreshToken = owner.kind === 'organization' ? userCredential : null;

    // Verify the connecting user can actually READ the folder before claiming it. The claim is GLOBAL
    // (one folder -> one lake, ever), so without this any user could squat a folder id
    // they don't own - ids appear in shared Drive URLs - and permanently lock out its real owner. Drive
    // 404s a folder the caller can't see, so a successful read IS the ownership proof (uses the user's
    // own credential, not the org copy).
    const { userDrive, folderAccess } = await getFolderAccessAsUser(req, driveFolderId, dataLakeId);
    // A throttle is not an access verdict: without this, Drive rate-limiting the probe would tell the
    // user they have no access to a folder they own, and they would go hunting a permission problem
    // that does not exist (#2395).
    if (!folderAccess.ok) {
      throw new TooManyRequestsError(
        'Google Drive is rate-limiting us right now, so we could not check that folder. Try connecting it again in a minute.'
      );
    }
    if (!folderAccess.exists) {
      await parkConnectionIfFolderGone(req, userDrive, driveFolderId, dataLakeId);
      throw new ForbiddenError('That Google Drive folder does not exist or you do not have access to it.');
    }
    if (!folderAccess.isFolder) {
      throw new BadRequestError('That Drive item is not a folder.');
    }
    if (!folderAccess.canRead) {
      throw new ForbiddenError('You do not have permission to read that Google Drive folder.');
    }

    // A Drive folder is claimable by at most one lake, and a lake is fed by at most one folder
    // (both enforced by unique indexes). Resolve to a connection id or reject the conflict clearly.
    const byFolder = await orgGoogleDriveConnectionRepository.findByDriveFolderId(driveFolderId);
    let connectionId: string;
    let claimedByThisRequest = false;

    if (byFolder) {
      if (byFolder.targetDataLakeId !== dataLakeId) {
        return res.status(409).json({ error: 'This Drive folder is already connected to another data lake' });
      }
      if (byFolder.disconnectRequestedAt) {
        return res
          .status(409)
          .json({ error: 'This Drive folder is still being disconnected. Try again once its files are removed.' });
      }
      // Same folder + lake: refresh the stored credential (a reconnect is often to fix a broken one)
      // and re-stamp connectedBy to this user, then re-ingest (the handler dedups by driveFileId). Set
      // connectedBy so ingest runs as a still-present user even if the original connector was deleted.
      const updated = await orgGoogleDriveConnectionRepository.updateCredential(
        byFolder.id,
        owner,
        oauthRefreshToken,
        req.user.id
      );
      if (!updated) {
        // Owner-scoped update matched nothing: the folder's existing connection belongs to another
        // tenant (findByDriveFolderId is global). Don't 202 a success that changed nothing.
        return res.status(409).json({ error: 'This Drive folder is already connected to another data lake' });
      }
      connectionId = byFolder.id;
    } else {
      // Only a NEW claim can add a second connector, so the lake claim is taken here and not up with the
      // cheap gates: a same-folder Re-sync on a lake that already carries a GitHub row must still reach
      // the reuse branch. Not gated on EnableDataLakeGitHub: with that flag off the client cannot see a
      // bound repository, so this is the only thing stopping a second connector.
      try {
        const created = await withLakeConnectorClaim(lake.id, 'googleDrive', claimedId =>
          orgGoogleDriveConnectionRepository.create(
            withConnectionId(claimedId, {
              ...(owner.kind === 'organization' && {
                organizationId: owner.organizationId,
                oauthRefreshToken: userCredential,
              }),
              authMode: 'oauth',
              driveFolderId,
              folderName,
              targetDataLakeId: dataLakeId,
              connectedBy: req.user.id,
              enabled: true,
              status: 'connected',
              connectedAt: new Date(),
            })
          )
        );
        connectionId = created.id;
        claimedByThisRequest = true;
      } catch (e) {
        // Unique targetDataLakeId: the lake is already connected to a different folder.
        const message = e instanceof Error ? e.message : String(e);
        if (/duplicate key|E11000/i.test(message)) {
          return res.status(409).json({ error: 'This data lake is already connected to a different Drive folder' });
        }
        throw e;
      }
    }

    try {
      // A reconnect of an EXISTING connection (byFolder matched, claimedByThisRequest false) is the
      // "Re-sync" button on a folder that already has a syncCursor - the explicit "re-sync everything"
      // action (#2396), so it bypasses the cursor and forces a full walk. A brand-new connection has no
      // cursor yet regardless, so forceFullWalk is a no-op there and omitted for clarity.
      await sendToQueue(
        Resource.driveLakeIngestQueue.url,
        claimedByThisRequest ? { connectionId } : { connectionId, forceFullWalk: true }
      );
    } catch (e) {
      // The connection row is what holds the GLOBAL driveFolderId claim, so an enqueue that fails
      // after we created it (SQS unavailable/throttled, an IAM denial, an unregistered queue) would
      // take the folder out of circulation for EVERY tenant until someone deleted the row by hand -
      // disabling it does not help, a disabled row still populates the unique index. Release the
      // claim and fail, so the folder stays re-claimable and the UI never reads Connected for a
      // folder whose ingest was never accepted.
      //
      // Only a claim THIS request took is released: on the reuse branch the connection pre-existed,
      // and tearing down a working connection because a re-sync could not be enqueued would be far
      // worse than the missed ingest (the resync poll re-enqueues it anyway).
      let released = false;
      if (claimedByThisRequest) {
        released = await orgGoogleDriveConnectionRepository.release(connectionId, owner).catch(() => false);
      }
      // The raw error is log-only: an SQS/IAM failure message carries queue urls and account ids.
      req.logger.error('Google Drive ingest enqueue failed', {
        connectionId,
        driveFolderId,
        claimedByThisRequest,
        released,
        error: e instanceof Error ? e.message : String(e),
      });
      throw new InternalServerError('Could not queue the Google Drive ingest. Please try again.');
    }

    // Only past the enqueue: a failed one releases a new claim, leaving the lake unbound and its
    // intent still wanted. Best-effort, since the bind stands without it (see the GitHub connect).
    await dataLakeRepository.clearPendingConnector(dataLakeId).catch((e: unknown) =>
      req.logger.warn('Google Drive connect: could not clear the pending connector', {
        connectionId,
        error: e instanceof Error ? e.message : String(e),
      })
    );

    return res.status(202).json({ connectionId, status: 'queued' });
  });

export const config = {
  api: {
    externalResolver: true,
  },
};

export default handler;
