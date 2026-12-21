import { refuseMcpKeyLakeJoin } from '@server/dataLakes/mcpKeyLakeJoin';
import { asyncHandler } from '@server/middlewares/asyncHandler';
import { baseApi } from '@server/middlewares/baseApi';
import { BadRequestError, ForbiddenError } from '@bike4mind/server-utils/utils/errors';
import { tagService } from '@bike4mind/services';
import {
  dataLakeAccessGrantRepository,
  dataLakeRepository,
  fabFileRepository,
  fileTagRepository,
  userRepository,
} from '@bike4mind/database';
import { toAccessContext } from '@bike4mind/server-utils/dataLakes/toAccessContext';
import { lakeConfigAuditDb } from '@bike4mind/server-utils/dataLakes/lakeConfigAuditDb';
import { lakeMembershipAuditDb } from '@bike4mind/server-utils/dataLakes/lakeMembershipAuditDb';
import { lakeConfigAuditPrincipal } from '@server/dataLakes/lakeConfigAuditPrincipal';
import { assertDataLakeWriteScope } from '@bike4mind/server-utils/dataLakes/dataLakeScopes';
import { FILES_WRITE_SCOPES } from '@bike4mind/server-utils/files/fileScopes';
import { requesterScopedUsers } from '@bike4mind/server-utils/auth/apiKeyAdminScope';

type TagIdQuery = { id?: string | string[] };

/** The editable fields, minus the id - the URL supplies that. Read off the service so the two cannot drift. */
type TagUpdateBody = Omit<Parameters<typeof tagService.update>[1], 'id'>;

/**
 * The `[id]` URL segment is the tag id on both verbs, and it wins over anything in the body. PUT
 * used to take the id from the body spread instead, which left the URL segment decorative on one
 * verb and load-bearing on the other: `PUT /api/files/tags/A` with a body of `{"id":"B"}` edited
 * tag B. Anything other than one non-empty string is refused outright: an array is never a valid
 * tag id, and picking a member out of one would be guessing at which caller meant what.
 */
const requireTagId = (query: TagIdQuery): string => {
  const { id } = query;

  if (typeof id !== 'string' || id.length === 0) {
    throw new BadRequestError('The URL must carry exactly one tag id');
  }

  return id;
};

const handler = baseApi({ requiredScopes: FILES_WRITE_SCOPES })
  .put(
    asyncHandler<{}, unknown, TagUpdateBody, TagIdQuery>(async (req, res) => {
      if (!req.user.id) {
        throw new ForbiddenError('Unauthorized');
      }
      // A renamed tag can join every file carrying it to a lake by prefix, outside the owner-gated add.
      refuseMcpKeyLakeJoin(req.apiKeyInfo);

      const result = await tagService.update(
        req.user.id,
        {
          ...req.body,
          id: requireTagId(req.query),
        },
        {
          db: {
            tags: fileTagRepository,
            fabFiles: fabFileRepository,
            dataLakes: dataLakeRepository,
            users: requesterScopedUsers(req, userRepository),
            dataLakeAccessGrants: dataLakeAccessGrantRepository,
            // A prefix-arm rename can flip a draft lake to active; without these that transition
            // would be the one status change the history does not contain.
            ...lakeConfigAuditDb,
            // A prefix-arm rename also moves files into or out of lakes in bulk; without this the
            // membership log would show no trace of a whole lake's worth of files changing hands.
            ...lakeMembershipAuditDb,
          },
          // Threaded so a failed audit write on that flip is reported through the request logger
          // rather than console.warn, which alerting cannot see.
          logger: req.logger,
          // This route accepts a `b4m_live_` key, so without this a key-driven rename that flips a
          // draft lake to active records the human it acts for instead of the key.
          auditPrincipal: lakeConfigAuditPrincipal(req.user, req.apiKeyInfo),
          // A rename can walk a file into or out of a lake via its `fileTagPrefix` content-tag arm
          // (see dataLakeScopes.ts) - only fired when tagService actually detects that match.
          assertWriteScope: () => assertDataLakeWriteScope(req),
          administeredOrgIds: (await toAccessContext(req)).administeredOrgIds,
        }
      );

      return res.json(result);
    })
  )
  .delete(
    asyncHandler<{}, unknown, unknown, TagIdQuery>(async (req, res) => {
      if (!req.user.id) {
        throw new ForbiddenError('Unauthorized');
      }

      const result = await tagService.remove(
        req.user.id,
        {
          id: requireTagId(req.query),
        },
        {
          db: {
            tags: fileTagRepository,
            fabFiles: fabFileRepository,
            dataLakes: dataLakeRepository,
            // Same reason as the rename above: a prefix-arm delete can drive an auto-activate.
            ...lakeConfigAuditDb,
            // Same reason as the rename above: a delete walks every prefix-only file out of a lake.
            ...lakeMembershipAuditDb,
          },
          // Same reason as the rename above.
          logger: req.logger,
          auditPrincipal: lakeConfigAuditPrincipal(req.user, req.apiKeyInfo),
          // Same reason as the rename above: a delete can walk a file out of a lake via the
          // prefix-arm content-tag signal.
          assertWriteScope: () => assertDataLakeWriteScope(req),
        }
      );

      return res.json(result);
    })
  );

export const config = {
  api: {
    externalResolver: true,
  },
};

export default handler;
