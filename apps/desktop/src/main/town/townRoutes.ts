import { z } from 'zod';
import type { TownMethod } from '@shared/town';

export const TOWN_BODY_LIMIT = 256 * 1024;
/** Two routes carry a picture of the scene. */
export const TOWN_SCENE_BODY_LIMIT = 1024 * 1024;

const OWN_ROUTES = '/api/premium-tavern/';
const SETTINGS_ROUTE = '/api/settings/fetch';
const AGENT_ROUTE = /^\/api\/agents\/[0-9a-f]{24}$/i;

const SCENE_ROUTES: ReadonlySet<string> = new Set([
  'POST /api/premium-tavern/mention',
  'POST /api/premium-tavern/trigger-heartbeat',
]);

/** Everything else the page may reach: these exact paths with this method, plus any query. */
const SHARED_ROUTES: ReadonlySet<string> = new Set([
  'GET /api/agents',
  'GET /api/cc-bridge/agents',
  'GET /api/cc-bridge/events',
  'POST /api/cc-bridge/command',
  'POST /api/ai/tavern-conversation',
  'POST /api/ai/barkeep-chat',
  'POST /api/sessions/create',
]);

/** Never resolved against: it only gives the URL parser a base to normalise a path on. */
const PARSE_BASE = 'https://town.invalid';

export interface TownRoute {
  /** The path and query to send. */
  url: string;
  bodyLimit: number;
  /** What the page gets instead of the server's answer, for a route that says more than it needs. */
  narrow?: (data: unknown) => unknown;
}

/**
 * Where a page's request goes, or null when it is not one the page may make. The path and the query
 * are split first and the allowlist reads the path alone. That path is the one the server will
 * see: one the URL parser would rewrite, or one holding an encoded separator, dot or percent, is
 * refused rather than normalised. A query may hold any of them.
 */
export function townRouteFor(method: TownMethod, target: string): TownRoute | null {
  // Printable ASCII only: the URL parser silently drops tabs and newlines.
  if (!/^\/[\x21-\x7e]*$/.test(target) || target.includes('#')) return null;
  const mark = target.indexOf('?');
  const path = mark < 0 ? target : target.slice(0, mark);
  if (path.includes('\\') || /%(2e|2f|5c|25|[01][0-9a-f]|7f)/i.test(path)) return null;
  if (path.split('/').some((segment, index) => index > 0 && (!segment || segment === '.' || segment === '..')))
    return null;

  let url: URL;
  try {
    url = new URL(target, PARSE_BASE);
  } catch {
    return null;
  }
  if (url.origin !== PARSE_BASE || url.pathname !== path) return null;

  const route = `${method} ${path}`;
  const allowed = { url: path + url.search, bodyLimit: TOWN_BODY_LIMIT };
  if (SCENE_ROUTES.has(route)) return { ...allowed, bodyLimit: TOWN_SCENE_BODY_LIMIT };
  if (path.startsWith(OWN_ROUTES) || SHARED_ROUTES.has(route)) return allowed;
  // The two below take no query at all.
  if (method !== 'GET' || mark >= 0) return null;
  if (path === SETTINGS_ROUTE) return { ...allowed, narrow: townSettings };
  return AGENT_ROUTE.test(path) ? allowed : null;
}

const settingRowSchema = z.object({
  settingName: z.enum(['EnableFmpFinancialData', 'EnableDungeonLifecycle']),
  settingValue: z.union([z.boolean(), z.string().regex(/^(true|false)$/i)]),
});

/** The two switches the page reads, name and value only; an answer in another shape gives none. */
export function townSettings(data: unknown): z.infer<typeof settingRowSchema>[] {
  if (!Array.isArray(data)) return [];
  return data.flatMap(row => {
    const parsed = settingRowSchema.safeParse(row);
    return parsed.success ? [parsed.data] : [];
  });
}
