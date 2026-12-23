import type { Request, Response } from 'express';
import { renderNotFoundPage } from './renderNotFoundPage';

/**
 * The not-found answer for a link that resolves to nothing. A browser navigation gets a readable page
 * instead of a bare JSON body; every other caller keeps the JSON. Unknown, revoked and lapsed share
 * tokens all land here, so both forms must stay identical across those cases (no enumeration signal).
 */
export function sendLinkNotFound(req: Request, res: Response) {
  res.setHeader('Vary', 'Accept');
  // Neither form may be stored by an edge cache that does not key on Accept: a cached JSON
  // 404 would otherwise be handed to the next browser navigation of the same link.
  res.setHeader('Cache-Control', 'no-store');
  if (!String(req.headers.accept ?? '').includes('text/html')) {
    return res.status(404).json({ error: 'Not found' });
  }
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'"
  );
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  res.setHeader('Referrer-Policy', 'no-referrer');
  return res.status(404).send(renderNotFoundPage());
}
