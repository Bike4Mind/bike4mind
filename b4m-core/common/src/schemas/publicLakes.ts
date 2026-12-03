import { z } from 'zod';

/**
 * `public_lakes` on the public API: which public lakes an API-key caller's unscoped (ambient) lake
 * reach includes. `all` keeps every public lake; `followed` keeps only the ones the caller follows.
 * Browser (signed-in session) callers are unaffected and keep the web app's follow filter.
 */
export const PUBLIC_LAKE_SCOPES = ['all', 'followed'] as const;
export const PublicLakeScopeSchema = z.enum(PUBLIC_LAKE_SCOPES);
export type PublicLakeScope = z.infer<typeof PublicLakeScopeSchema>;

const FOLLOW_OFF_NOTE =
  'While lake following is switched off on the deployment there is no follow set, so `followed` behaves as `all`.';

/** Description of `public_lakes` on a request that retrieves from lakes. */
export const PUBLIC_LAKES_RETRIEVAL_DESCRIPTION =
  'Which public lakes unscoped lake retrieval may read for an API-key caller. `all` (the default) keeps ' +
  'every public lake; `followed` keeps only public lakes you follow (`POST /api/v1/data-lakes/{id}/follow`). ' +
  'Lakes you own or reach through an organization, share or plan are never dropped. Ignored for a signed-in ' +
  `browser session. ${FOLLOW_OFF_NOTE}`;

/** Description of `public_lakes` on `GET /api/v1/data-lakes`. */
export const PUBLIC_LAKES_LIST_DESCRIPTION =
  '`all` (the default) lists every public lake. `followed` drops public lakes you reach only because they ' +
  "are public and that you do not follow (`access_reason: 'public'`); every other row stays. " +
  FOLLOW_OFF_NOTE;

/**
 * The scope a request-driven turn carries: an API-key caller gets its requested scope or `all`; a
 * browser caller gets none, which keeps the web app's follow filter.
 */
export function requestPublicLakeScope(
  isApiKeyCaller: boolean,
  requested: PublicLakeScope | undefined
): PublicLakeScope | undefined {
  return isApiKeyCaller ? (requested ?? 'all') : undefined;
}
