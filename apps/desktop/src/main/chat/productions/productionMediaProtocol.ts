import { protocol, type CustomScheme } from 'electron';
import { serveFileRange } from '../media/protocol';
import {
  PRODUCTION_MEDIA_SCHEME,
  parseProductionMediaUrl,
  type ProductionMediaForScope,
  type ProductionMediaStore,
} from './ProductionMediaStore';

/** Declared with every other scheme (main/privilegedSchemes.ts); like b4m-media, deliberately not `bypassCSP`. */
export const PRODUCTION_MEDIA_PRIVILEGED_SCHEME: CustomScheme = {
  scheme: PRODUCTION_MEDIA_SCHEME,
  privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true },
};

/** Serves a production's kept local media to the renderer. Must run after the app is ready. */
export function registerProductionMediaProtocol(
  storeForScope: ProductionMediaForScope,
  currentScope: () => string | null
): void {
  protocol.handle(PRODUCTION_MEDIA_SCHEME, request => {
    const scope = currentScope();
    return serveProductionMedia(scope ? storeForScope(scope) : null, request, () => currentScope() === scope);
  });
}

export async function serveProductionMedia(
  store: Pick<ProductionMediaStore, 'locate'> | null,
  request: Request,
  stillCurrent = () => true
): Promise<Response> {
  const parsed = parseProductionMediaUrl(request.url);
  const file = store && parsed ? await store.locate(parsed.productionId, parsed.fileId) : null;
  if (!file || !stillCurrent()) return new Response('Not found', { status: 404 });
  return serveFileRange(file, request, { 'X-Content-Type-Options': 'nosniff' });
}
