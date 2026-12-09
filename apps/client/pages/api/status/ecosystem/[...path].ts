/**
 * GET /api/status/ecosystem/index.json, /api/status/ecosystem/products/<slug>.json and the product feeds
 * (products/<slug>.atom, products/<slug>.rss) and badges (badges/<slug>.svg) - the public
 * ecosystem files for a deployment with no status site. Same caching, gating and read-only rules as
 * /api/status/<file>; the hub's own files never read these.
 */
import type { NextApiRequest, NextApiResponse } from 'next';
import { resolveEcosystemTarget, serveStatusTarget } from '../[file]';

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  const raw = req.query.path;
  const segments = Array.isArray(raw) ? raw : typeof raw === 'string' ? [raw] : [];
  return serveStatusTarget(req, res, resolveEcosystemTarget(segments));
}
