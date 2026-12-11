import { EXPOSURE_CEILING_EXCEEDED_ERROR_CODE } from '@bike4mind/common';
import type { TransportResponse } from '../../transport/types';

export const SKILLS_SCOPE = 'skills:write';

export const SCOPE_REFUSED = 'The key needs skills:write. Create an MCP key that opts into updating skills.';

export const SKILL_NOT_FOUND = 'No skill with that id is visible to this key. Call list_skills for ids.';

/** The `error` text of an API error body, or `fallback` when there is none. */
export function apiError(res: TransportResponse, fallback: string): string {
  const error = (res.json as { error?: unknown } | undefined)?.error;
  return typeof error === 'string' && error.trim() ? error : fallback;
}

/**
 * A 403 in words: the key's missing scope when the route names one, the key's exposure ceiling when the write
 * would reach past it, else the route's own reason.
 */
export function forbidden(res: TransportResponse, action: string): string {
  const body = (res.json ?? {}) as { required_scopes?: unknown; errorCode?: unknown };
  const scopes = body.required_scopes;
  if (Array.isArray(scopes) && scopes.length > 0) return `${action} was refused. ${SCOPE_REFUSED}`;
  if (body.errorCode === EXPOSURE_CEILING_EXCEEDED_ERROR_CODE) return exposureRefused(res, action);
  return `${action} was refused: ${apiError(res, 'forbidden')}.`;
}

function exposureRefused(res: TransportResponse, action: string): string {
  const { exposure_ceiling: ceiling, audience } = (res.json ?? {}) as {
    exposure_ceiling?: unknown;
    audience?: unknown;
  };
  if (typeof ceiling !== 'string' || typeof audience !== 'string') {
    return `${action} was refused: ${apiError(res, "it is beyond this key's exposure ceiling")}`;
  }
  return (
    `${action} was refused: this key's exposure ceiling is ${ceiling}, and the change would reach a ${audience} ` +
    'audience. Nothing was changed. Ask the user to do this in Bike4Mind in the browser, or with an MCP key whose ' +
    `exposure ceiling is ${audience}${audience === 'public' ? '' : ' or wider'}.`
  );
}

export const str = (v: unknown) => (typeof v === 'string' ? v : '');
export const strOrNull = (v: unknown) => (typeof v === 'string' ? v : null);

/** Where the skill is edited in the app, and where a first listing is published from. */
export const skillPageUrl = (baseUrl: string, id: string) => `${baseUrl.replace(/\/+$/, '')}/skills/${id}`;
