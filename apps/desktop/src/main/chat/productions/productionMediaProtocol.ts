import { protocol, type CustomScheme } from 'electron';
import { serveFileRange } from '../media/protocol';
import { PRODUCTION_MEDIA_SCHEME, parseProductionMediaUrl, type ProductionMediaStore } from './ProductionMediaStore';

/** Declared with every other scheme (main/privilegedSchemes.ts); like b4m-media, deliberately not `bypassCSP`. */
export const PRODUCTION_MEDIA_PRIVILEGED_SCHEME: CustomScheme = {
  scheme: PRODUCTION_MEDIA_SCHEME,
  privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true },
};

/** Serves a production's kept local media to the renderer. Must run after the app is ready. */
export function registerProductionMediaProtocol(store: Pick<ProductionMediaStore, 'locate'>): void {
  protocol.handle(PRODUCTION_MEDIA_SCHEME, request => serveProductionMedia(store, request));
}

export async function serveProductionMedia(
  store: Pick<ProductionMediaStore, 'locate'>,
  request: Request
): Promise<Response> {
  const parsed = parseProductionMediaUrl(request.url);
  const file = parsed ? await store.locate(parsed.productionId, parsed.fileId) : null;
  if (!file) return new Response('Not found', { status: 404 });
  return serveFileRange(file, request, { 'X-Content-Type-Options': 'nosniff' });
}
