import { defineEndpoint } from '../defineEndpoint';
import { ApiKeyScope } from '../../types/entities/UserApiKeyTypes';
import { CreateSessionRequestSchema, SessionResponseSchema } from '../../schemas/session';
import { ApiErrorSchema, ScopeForbiddenErrorSchema } from '../../schemas/chat';

export const createSessionContract = defineEndpoint({
  method: 'post',
  path: '/api/v1/sessions',
  operationId: 'createSession',
  summary: 'Create a session',
  description:
    'Creates a session (called a "notebook" in the product UI). Pass the returned `id` as ' +
    '`sessionId` to `POST /api/chat`, then poll `GET /api/v1/quests/{id}` for the reply. An API ' +
    'key needs `notebooks:write` for this call, so a chat round trip needs that scope as well as ' +
    '`ai:chat`. A key holding `ai:generate` without `notebooks:write` may create a bare session only ' +
    '(`name`, `lastUsedModel`, `temperature`, `autoNamePlaceholder`, `retentionMode`); any other field is a 403. ' +
    'Unknown body fields are ignored. Naming a data lake with `dataLakeId` (ids come from ' +
    "`GET /api/v1/data-lakes`) seeds the session with that lake's retrieval defaults and turns on " +
    'forced retrieval. Set `organizationId` to create in an organization you belong to; this binding cannot be changed later. ' +
    'Set `retentionMode` to `temporary` for a temporary chat, which stays out of lists and search and is deleted 30 days after creation.',
  tags: ['Sessions'],
  auth: 'apiKeyOrJwt',
  // ai:chat is deliberately not OR'd in: create can attach the session to a project, which shares
  // its files, so a chat-only key must not reach it. ai:generate is admitted only for a bare
  // session: the handler 403s a key without notebooks:write that sets anything beyond the fields
  // listed in the description.
  scopes: [ApiKeyScope.WRITE_NOTEBOOKS, ApiKeyScope.AI_GENERATE],
  request: CreateSessionRequestSchema,
  emitsRateLimitHeaders: true,
  requestExample: { name: 'Quarterly analysis' },
  responses: {
    200: { description: 'The created session.', schema: SessionResponseSchema },
    400: { description: 'The request could not be processed (for example a bad project id).', schema: ApiErrorSchema },
    403: {
      description:
        'The key lacks `notebooks:write` (or holds only `ai:generate` and set a field beyond a bare ' +
        'session), is not bound to a requested data lake, or the caller is not ' +
        'entitled to the requested `surface`.',
      schema: ScopeForbiddenErrorSchema,
    },
    404: { description: 'A named data lake or project was not found.', schema: ApiErrorSchema },
  },
  codeSample: {
    authToken: 'b4m_live_<key>',
    streaming: false,
    body: { name: 'Quarterly analysis' },
  },
});
