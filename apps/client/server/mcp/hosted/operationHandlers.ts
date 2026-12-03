import type { OperationName } from '@bike4mind/mcp-server';

/** A route's default export, typed loosely: next-connect routers take express types the dispatcher only shims. */
export type RouteModule = { default: (req: never, res: never) => unknown };
export type RouteLoader = () => Promise<RouteModule>;

/**
 * The route module each MCP operation dispatches to in-process. Keyed by the OPERATIONS map in
 * b4m-core/mcp-server/src/transport/operations.ts; `satisfies` fails the build when an operation is added there
 * without an entry here, and operationHandlers.test.ts pins each import to the file OPERATIONS[op].path names.
 * `null` marks an operation whose route has not landed (PENDING_ROUTES in mcpOperationScopeGateLedger.ts).
 */
export const OPERATION_HANDLERS = {
  listWhatsNew: () => import('@pages/api/v1/whats-new'),
  listModels: () => import('@pages/api/v1/models'),
  getMe: () => import('@pages/api/v1/me'),
  getCreditBalance: () => import('@pages/api/v1/credits'),
  publishArtifact: () => import('@pages/api/v1/artifacts/[id]/publish'),
  republishArtifact: () => import('@pages/api/v1/artifacts/[id]/republish'),
  listPublishedPages: () => import('@pages/api/v1/published-pages/index'),
  createPublishedPageUpload: () => import('@pages/api/v1/published-pages/uploads/index'),
  finalizePublishedPage: () => import('@pages/api/v1/published-pages/uploads/[draft_id]/finalize'),
  getPublishedPage: () => import('@pages/api/v1/published-pages/[public_id]/index'),
  updatePublishedPage: () => import('@pages/api/v1/published-pages/[public_id]/index'),
  deletePublishedPage: () => import('@pages/api/v1/published-pages/[public_id]/index'),
  restorePublishedPageVersion: () => import('@pages/api/v1/published-pages/[public_id]/restore'),
  listPublishedPageShareLinks: () => import('@pages/api/v1/published-pages/[public_id]/share-links/index'),
  createPublishedPageShareLink: () => import('@pages/api/v1/published-pages/[public_id]/share-links/index'),
  revokePublishedPageShareLink: () => import('@pages/api/v1/published-pages/[public_id]/share-links/[link_id]'),
  listPublishedPageComments: () => import('@pages/api/v1/published-pages/[public_id]/comments/index'),
  createPublishedPageComment: () => import('@pages/api/v1/published-pages/[public_id]/comments/index'),
  updatePublishedPageComment: () => import('@pages/api/v1/published-pages/[public_id]/comments/[comment_id]'),
  deletePublishedPageComment: () => import('@pages/api/v1/published-pages/[public_id]/comments/[comment_id]'),
  downloadPublishedPageFile: () => import('@pages/api/v1/published-pages/[public_id]/files/download'),
  getMcpConfirmation: null,
  withdrawMcpConfirmation: null,
} as const satisfies Record<OperationName, RouteLoader | null>;
