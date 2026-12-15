import { defineEndpoint } from '../defineEndpoint';
import { ApiKeyScope } from '../../types/entities/UserApiKeyTypes';
import { SessionIdParamSchema } from '../../schemas/session';
import {
  CreateSessionInviteRequestSchema,
  CreatedSessionInviteSchema,
  ListSessionInvitesResponseSchema,
  SessionInviteParamSchema,
  SessionInviteStatusQuerySchema,
} from '../../schemas/sessionSharingPublic';
import { PaginationQuerySchema } from '../../schemas/pagination';
import { ApiErrorSchema, ScopeForbiddenErrorSchema } from '../../schemas/chat';
import { ExposureCeilingForbiddenSchema, INVITE_EXPOSURE_403_NOTE } from './skillExposureResponses';

/**
 * Share links and invites for a session (a "notebook" in the product UI), as `/api/v1` twins of the
 * SPA routes `/api/sessions/{id}/invites` and `/api/invites/{id}` (which are unchanged).
 */

// notebooks:write is accepted for the read so a key that mints links can list what it minted.
const READ_SCOPES = [ApiKeyScope.READ_NOTEBOOKS, ApiKeyScope.WRITE_NOTEBOOKS];

const READ_FORBIDDEN = 'The API key holds neither `notebooks:read` nor `notebooks:write`.';
const WRITE_FORBIDDEN = 'The API key lacks `notebooks:write`.';

const NOT_SHAREABLE_404 =
  'No session with that id is yours to share. A session you can read but not share, one that does ' +
  'not exist, a deleted session and a malformed id are all reported as 404, so session ids cannot be ' +
  'probed through this endpoint.';

const RATE_LIMITED = { description: 'Per-user rate limit exceeded.', schema: ApiErrorSchema };

const INVITE_EXAMPLE = { permissions: ['read'] };

export const listSessionInvitesContract = defineEndpoint({
  method: 'get',
  path: '/api/v1/sessions/{id}/invites',
  operationId: 'listSessionInvites',
  summary: "List a session's invites and share links",
  description:
    'Lists the invites and share links made for a session you can share, revoked ones included (see ' +
    '`revoked_at`). Recipient addresses you did not type yourself are withheld, except for platform ' +
    'admins (see `recipients`). Links are never returned here. Cursor-paginated (see the pagination ' +
    'convention): pass `next_cursor` back as `cursor` until it is `null`.',
  tags: ['Sessions'],
  auth: 'apiKeyOrJwt',
  scopes: READ_SCOPES,
  pathParams: SessionIdParamSchema,
  queryParams: PaginationQuerySchema.extend({
    status: SessionInviteStatusQuerySchema.optional().describe(
      'Only invites with at least one recipient in this state.'
    ),
  }),
  emitsRateLimitHeaders: true,
  responses: {
    200: { description: 'One page of invites, ordered by `id`.', schema: ListSessionInvitesResponseSchema },
    403: { description: READ_FORBIDDEN, schema: ScopeForbiddenErrorSchema },
    404: { description: NOT_SHAREABLE_404, schema: ApiErrorSchema },
    422: {
      description:
        '`limit` or `status` is out of range, or `cursor` is malformed or was issued by a different ' +
        'endpoint. A cursor is opaque: pass back exactly the `next_cursor` you were given.',
      schema: ApiErrorSchema,
    },
    429: RATE_LIMITED,
  },
  codeSample: { authToken: 'b4m_live_<key>', streaming: false, body: {} },
});

export const createSessionInviteContract = defineEndpoint({
  method: 'post',
  path: '/api/v1/sessions/{id}/invites',
  operationId: 'createSessionInvite',
  summary: 'Create a share link for a session',
  description:
    'Creates a share link for a session you can share. With no `recipients` it names nobody, and ' +
    'anyone holding the link can accept it; with recipients, each one that resolves is emailed the ' +
    'link. The response carries the link once. You cannot grant a permission you do not hold. ' +
    'Recipient email is sent in the background, so a mail failure does not fail the invite. Unknown ' +
    'body fields are rejected.',
  tags: ['Sessions'],
  auth: 'apiKeyOrJwt',
  scopes: [ApiKeyScope.WRITE_NOTEBOOKS],
  pathParams: SessionIdParamSchema,
  request: CreateSessionInviteRequestSchema,
  requestExample: INVITE_EXAMPLE,
  emitsRateLimitHeaders: true,
  responses: {
    200: { description: 'The invite, with its share link.', schema: CreatedSessionInviteSchema },
    400: {
      description:
        'The body is not valid JSON, or the invite cannot be created as asked (for example, it grants a ' +
        'permission the caller does not hold).',
      schema: ApiErrorSchema,
    },
    403: {
      description:
        "The API key lacks `notebooks:write`, or the caller's account may not send invitations right now." +
        INVITE_EXPOSURE_403_NOTE,
      schema: ExposureCeilingForbiddenSchema,
    },
    404: { description: NOT_SHAREABLE_404, schema: ApiErrorSchema },
    422: {
      description: 'Request body failed validation, or `expires_at` is not in the future.',
      schema: ApiErrorSchema,
    },
    429: {
      description: 'Per-user rate limit exceeded, or the invitation email budget is used up.',
      schema: ApiErrorSchema,
    },
  },
  codeSample: { authToken: 'b4m_live_<key>', streaming: false, body: INVITE_EXAMPLE },
});

export const revokeSessionInviteContract = defineEndpoint({
  method: 'delete',
  path: '/api/v1/sessions/{id}/invites/{invite_id}',
  operationId: 'revokeSessionInvite',
  summary: 'Revoke a session share link or invite',
  description:
    'Revokes an invite or share link made for a session you can share. The link can no longer be ' +
    'accepted; access already granted through it is kept. Revoking an invite that is already revoked keeps its original revocation time and answers 204.',
  tags: ['Sessions'],
  auth: 'apiKeyOrJwt',
  scopes: [ApiKeyScope.WRITE_NOTEBOOKS],
  pathParams: SessionInviteParamSchema,
  emitsRateLimitHeaders: true,
  responses: {
    204: { description: 'The invite is revoked.', noBody: true },
    403: { description: WRITE_FORBIDDEN, schema: ScopeForbiddenErrorSchema },
    404: {
      description: `${NOT_SHAREABLE_404} An invite that does not belong to the session is a 404 too.`,
      schema: ApiErrorSchema,
    },
    429: RATE_LIMITED,
  },
  codeSample: { authToken: 'b4m_live_<key>', streaming: false },
});
