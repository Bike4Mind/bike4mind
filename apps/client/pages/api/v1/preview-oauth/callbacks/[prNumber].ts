import type { Request, RequestHandler, Response } from 'express';
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
  PreviewOAuthCallbackBodySchema,
  PreviewOAuthCallbackMutationResponseSchema,
  PreviewOAuthCallbackParamsSchema,
  PreviewOAuthCallbackQuerySchema,
  PreviewOAuthCallbackResponseSchema,
  deletePreviewOAuthCallbackContract,
  getPreviewOAuthCallbackContract,
  putPreviewOAuthCallbackContract,
} from '@bike4mind/common';
import { getOAuthCallbackPresence } from '@bike4mind/database';
import { mutatePreviewOAuthCallback } from '@bike4mind/server-utils/oauth/previewOAuthCallbackService';
import { recordAdminActionFromRequest } from '@bike4mind/server-utils/utils/adminAudit';
import { previewOAuthCallbackPolicy } from '@bike4mind/server-utils/utils/config';
import { nextRouteForContract, type ContractRequest } from '@server/middlewares/defineNextRoute';
import { dispatchByMethod } from '@server/middlewares/dispatchByMethod';
import { authorizePreviewOAuthCallback } from '@server/oauth/previewCallbackAccess';

const validateInput: RequestHandler = (req, _res, next) => {
  if (req.body === '') req.body = undefined;
  const { prNumber, ...query } = req.query;
  // Next merges dynamic path values into query. A literal query string must still be refused.
  if (
    req.url.includes('?') ||
    !PreviewOAuthCallbackParamsSchema.safeParse({ prNumber }).success ||
    !PreviewOAuthCallbackQuerySchema.safeParse(query).success ||
    !PreviewOAuthCallbackBodySchema.safeParse(req.body).success
  ) {
    throw new BadRequestError('Invalid callback request', { errorCode: 'invalid_callback_request' });
  }
  next();
};

function failure(error: unknown, req: Request, res: Response) {
  const [status, code] =
    error instanceof ForbiddenError
      ? ([403, 'callback_capability_denied'] as const)
      : error instanceof NotFoundError
        ? ([404, 'callback_target_unavailable'] as const)
        : error instanceof ConflictError
          ? ([409, 'callback_conflict'] as const)
          : ([500, 'callback_operation_unconfirmed'] as const);
  if (status === 500) req.logger.error('Preview callback operation unconfirmed', { errorCode: code });
  return res.status(status).json({ error: code, errorCode: code, request_id: req.requestId });
}

const get = nextRouteForContract(getPreviewOAuthCallbackContract)
  .use(validateInput)
  .get(async (req, res) => {
    try {
      const target = authorizePreviewOAuthCallback(req, previewOAuthCallbackPolicy, req.validatedParams.prNumber);
      const present = await getOAuthCallbackPresence(target.clientId, target.callbackUri);
      return res.json(
        PreviewOAuthCallbackResponseSchema.parse({
          ...target,
          present,
          changed: false,
          requestId: req.requestId,
          observedAt: new Date().toISOString(),
        })
      );
    } catch (error) {
      return failure(error, req, res);
    }
  });

const mutate =
  (operation: 'put' | 'delete') =>
  async (req: ContractRequest<typeof putPreviewOAuthCallbackContract>, res: Response) => {
    try {
      const target = authorizePreviewOAuthCallback(req, previewOAuthCallbackPolicy, req.validatedParams.prNumber);
      const result = await mutatePreviewOAuthCallback(
        { clientId: target.clientId, callbackUri: target.callbackUri, operation },
        async mutation => {
          const audit = await recordAdminActionFromRequest(req, {
            action:
              operation === 'put' ? 'oauth_client.preview_callback_added' : 'oauth_client.preview_callback_removed',
            target: { kind: 'oauthClient', id: mutation.clientDbId, displayName: target.clientId },
            summary: operation === 'put' ? 'Confirmed preview callback presence' : 'Confirmed preview callback absence',
            details: {
              clientId: target.clientId,
              prNumber: target.prNumber,
              callbackUri: target.callbackUri,
              operation,
              changed: mutation.changed,
            },
          });
          if (!audit?.id) throw new Error('Callback audit unconfirmed');
          return { id: audit.id };
        }
      );
      return res.json(
        PreviewOAuthCallbackMutationResponseSchema.parse({
          ...target,
          present: result.present,
          changed: result.changed,
          auditId: result.auditId,
          requestId: req.requestId,
          observedAt: new Date().toISOString(),
        })
      );
    } catch (error) {
      return failure(error, req, res);
    }
  };

const put = nextRouteForContract(putPreviewOAuthCallbackContract).use(validateInput).put(mutate('put'));
const remove = nextRouteForContract(deletePreviewOAuthCallbackContract).use(validateInput).delete(mutate('delete'));
const dispatch = dispatchByMethod({ GET: get, PUT: put, DELETE: remove });

export default function handler(req: Request, res: Response) {
  res.setHeader('Cache-Control', 'no-store');
  // Both the generic dispatcher and Next's GET handling imply HEAD; this capability does not.
  if (!['GET', 'PUT', 'DELETE'].includes(req.method)) {
    res.setHeader('Allow', 'GET, PUT, DELETE');
    return res.status(405).json({ error: 'method_not_allowed', errorCode: 'method_not_allowed' });
  }
  return dispatch(req, res);
}

export const config = { api: { externalResolver: true } };
