import { defineEndpoint } from '../defineEndpoint';
import { ApiErrorSchema } from '../../schemas/chat';
import {
  PublishedPageAgentPermissionResourceSchema,
  PublishedPageIdParamSchema,
} from '../../schemas/publishedPagePublic';

/**
 * The owner's standing permission for their API keys to republish, restore and comment on one page at its
 * current visibility without a browser confirmation (exposureCeiling.ts honors it). JWT only, so a key can
 * never grant itself the permission. Served by apps/client/pages/api/v1/published-pages/[public_id]/agent-permission.ts.
 */

const TAGS = ['Published pages'];

const DESCRIPTION =
  'While the page stays at the visibility it was granted at, a republish, restore or comment from your API ' +
  'keys that opens the page to no wider audience runs without asking you to confirm it in a browser. ' +
  'Unpublishing, settings changes and share links always ask. The permission is honored only while the page is at ' +
  'the visibility it was granted at: it pauses while the visibility differs, and resumes if it returns. A grant ' +
  "made below public is removed when the page gets its first share link. Only the page's owner can grant it; " +
  'any manager of the page can revoke it. ' +
  'Authenticate with a JWT access token of a signed-in user: an API key cannot set it.';

const RESPONSES = {
  200: { description: 'The permission now in effect.', schema: PublishedPageAgentPermissionResourceSchema },
  401: { description: 'Missing or invalid JWT.', schema: ApiErrorSchema },
  404: {
    description: 'No such page, you do not manage it, or (granting) you manage it but do not own it.',
    schema: ApiErrorSchema,
  },
  429: { description: 'Per-user rate limit exceeded.', schema: ApiErrorSchema },
} as const;

export const setPublishedPageAgentPermissionContract = defineEndpoint({
  method: 'put',
  path: '/api/v1/published-pages/{public_id}/agent-permission',
  operationId: 'setPublishedPageAgentPermission',
  summary: 'Let your agents update a page without confirmation',
  description: "Grants the permission at the page's current visibility, replacing any earlier grant. " + DESCRIPTION,
  tags: TAGS,
  auth: 'jwtOnly',
  pathParams: PublishedPageIdParamSchema,
  responses: RESPONSES,
  codeSample: { authToken: '<access_token>', streaming: false },
});

export const revokePublishedPageAgentPermissionContract = defineEndpoint({
  method: 'delete',
  path: '/api/v1/published-pages/{public_id}/agent-permission',
  operationId: 'revokePublishedPageAgentPermission',
  summary: 'Stop letting your agents update a page without confirmation',
  description: 'Removes the permission; later agent updates ask for confirmation again. ' + DESCRIPTION,
  tags: TAGS,
  auth: 'jwtOnly',
  pathParams: PublishedPageIdParamSchema,
  responses: RESPONSES,
  codeSample: { authToken: '<access_token>', streaming: false },
});
