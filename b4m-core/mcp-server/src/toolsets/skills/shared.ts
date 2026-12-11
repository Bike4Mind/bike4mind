import type { TransportResponse } from '../../transport/types';

export const SKILLS_SCOPE = 'skills:write';

export const SCOPE_REFUSED = 'The key needs skills:write. Create an MCP key that opts into updating skills.';

export const SKILL_NOT_FOUND = 'No skill with that id is visible to this key. Call list_skills for ids.';

/** The `error` text of an API error body, or `fallback` when there is none. */
export function apiError(res: TransportResponse, fallback: string): string {
  const error = (res.json as { error?: unknown } | undefined)?.error;
  return typeof error === 'string' && error.trim() ? error : fallback;
}

/** A 403 in words: the key's missing scope when the route names one, else the route's own reason. */
export function forbidden(res: TransportResponse, action: string): string {
  const scopes = (res.json as { required_scopes?: unknown } | undefined)?.required_scopes;
  if (Array.isArray(scopes) && scopes.length > 0) return `${action} was refused. ${SCOPE_REFUSED}`;
  return `${action} was refused: ${apiError(res, 'forbidden')}.`;
}

export const str = (v: unknown) => (typeof v === 'string' ? v : '');
export const strOrNull = (v: unknown) => (typeof v === 'string' ? v : null);

/** Where the skill is edited in the app, and where a first listing is published from. */
export const skillPageUrl = (baseUrl: string, id: string) => `${baseUrl.replace(/\/+$/, '')}/skills/${id}`;
