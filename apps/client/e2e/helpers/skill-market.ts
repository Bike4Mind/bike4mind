import { expect, type APIRequestContext, type APIResponse } from '@playwright/test';
import { wafBypassHeaders } from './waf-bypass';

// Skills and Skill Market calls for skills.spec.ts and skill-market.spec.ts. `auth` is either a session
// token or an API key: the /api/v1 routes take both, the /api/skills/* SPA routes only a session.

const baseURL = () => process.env.API_URL || 'http://localhost:3000';

type Method = 'GET' | 'POST' | 'PUT' | 'DELETE';

/** A raw call, so a caller can assert a refusal as readily as a success. The Origin header passes csrfProtection. */
export function skillsApi(
  request: APIRequestContext,
  auth: string,
  method: Method,
  path: string,
  data?: unknown
): Promise<APIResponse> {
  return request.fetch(`${baseURL()}${path}`, {
    method,
    headers: { ...wafBypassHeaders(), Authorization: `Bearer ${auth}`, Origin: new URL(baseURL()).origin },
    ...(data === undefined ? {} : { data }),
  });
}

/** Calls the route and asserts its status, returning the parsed body (undefined for a 204). */
export async function skillsApiJson<T = Record<string, unknown>>(
  request: APIRequestContext,
  auth: string,
  method: Method,
  path: string,
  expected: number,
  data?: unknown
): Promise<T> {
  const response = await skillsApi(request, auth, method, path, data);
  const text = await response.text();
  expect(response.status(), `${method} ${path}: ${text.slice(0, 500)}`).toBe(expected);
  return (text ? JSON.parse(text) : undefined) as T;
}

export function skillMd(name: string, description: string, body: string): string {
  return `---\nname: ${name}\ndescription: ${description}\n---\n\n${body}\n`;
}

export type V1Skill = {
  id: string;
  name: string;
  file_count: number;
  files: Array<{ path: string; content: string }>;
};

export type V1Version = {
  id: string;
  version: number;
  review_status?: string;
  scan_status?: string;
  scan_findings?: Array<{ rule: string; severity: string }>;
  review_note?: string | null;
  snapshot: { name: string; body: string; files: Array<{ path: string; content: string }> };
};

export type V1Listing = {
  id: string;
  name: string;
  status: string;
  visibility: string;
  current_version: number | null;
  source_skill_id?: string;
  share_token?: string;
  latest_version?: number;
  pending_version?: number | null;
};

export type V1SubmitResult = { listing: V1Listing; version: V1Version };

/** POST /api/v1/skills: a skill from a SKILL.md, with optional `scripts/` and `references/` files. */
export function apiV1CreateSkill(
  request: APIRequestContext,
  auth: string,
  body: { skill_md: string; files?: Record<string, string> }
): Promise<V1Skill> {
  return skillsApiJson<V1Skill>(request, auth, 'POST', '/api/v1/skills', 201, body);
}

/**
 * Withdraws (if still live) and then permanently deletes the author's listing. Best-effort, for
 * teardown: a listing a test already withdrew answers 409 to the withdraw, which is fine.
 */
export async function apiDeleteListing(request: APIRequestContext, authorToken: string, listingId: string) {
  const withdrawn = await skillsApi(request, authorToken, 'DELETE', `/api/v1/skills/market/listings/${listingId}`);
  if (![204, 409, 404].includes(withdrawn.status())) {
    console.warn(`Withdraw listing ${listingId}: ${withdrawn.status()} ${await withdrawn.text()}`);
  }
  const deleted = await skillsApi(request, authorToken, 'DELETE', `/api/skills/market/${listingId}/permanent`);
  if (![204, 404].includes(deleted.status())) {
    console.warn(`Delete listing ${listingId}: ${deleted.status()} ${await deleted.text()}`);
  }
}
