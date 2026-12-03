// @vitest-environment node
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ApiKeyScope, CONFINED_API_KEY_SCOPES } from '@bike4mind/common';
import { decideScopeGate } from '@bike4mind/server-utils/middlewares/apiKeyScopeGate';
import { doorSitesIn, stripComments } from '../../scripts/apiKeyScopeRoutes';

const API_DIR = path.join(__dirname, '..', '..', 'pages', 'api');
const NO_STAGING: ReadonlySet<string> = new Set();
const A = ApiKeyScope;

/**
 * Routes that came off the posture ledger with their own scope, all grandfathering legacy keys.
 * The scopes are read from each route's own `baseApi` door, so this pins what the route declares
 * and then runs it through the gate apiKeyAuth uses.
 */
const ROUTE_SCOPES: Record<string, ApiKeyScope[]> = {
  'agent-executions/[id]/index.ts': [A.AI_CHAT, A.AI_GENERATE, A.ADMIN],
  'api-keys/index.ts': [A.API_KEYS_MANAGE, A.ADMIN],
  'blog/generate-featured-image.ts': [A.AI_GENERATE, A.ADMIN],
  'briefcase/catalog.ts': [A.AI_CHAT, A.AI_GENERATE, A.ADMIN],
  'cc-bridge/agents.ts': [A.ADMIN],
  'mementos/create.ts': [A.AI_GENERATE, A.ADMIN],
  'mementos/index.ts': [A.ME_READ, A.ADMIN],
  'organizations/[id]/index.ts': [A.ME_READ, A.DATALAKE_SHARE, A.ADMIN],
  'organizations/index.ts': [A.ME_READ, A.ADMIN],
  'prompts/index.ts': [A.ADMIN],
  'publish/[publicId]/share-token.ts': [A.ARTIFACTS_PUBLISH, A.ADMIN],
  'reg-invites/index.ts': [A.ME_READ, A.ADMIN],
  'reg-invites/refer.ts': [A.ADMIN],
  'research/agents/[id]/tasks/index.ts': [A.READ_AGENTS, A.WRITE_AGENTS, A.ADMIN],
  'research/agents/index.ts': [A.READ_AGENTS, A.WRITE_AGENTS, A.ADMIN],
  'sessions/bulk.ts': [A.READ_NOTEBOOKS, A.WRITE_NOTEBOOKS, A.ADMIN],
  'settings/fetch.ts': [A.ME_READ, A.ADMIN],
  'settings/serverConfig.ts': [A.AI_CHAT, A.AI_GENERATE, A.ME_READ, A.ADMIN],
  'usage/index.ts': [A.ME_READ, A.ADMIN],
  'user/accept-policies.ts': [A.ADMIN],
  'users/[id]/update.ts': [A.ADMIN],
  'users/index.ts': [A.ME_READ, A.ADMIN],
};

/** `auth: false` publish routes: the key gate is the hand-mounted shim, not the baseApi door. */
const SHIM_ROUTES = ['publish/annotations/[publicId].ts', 'publish/gate/owner.ts', 'publish/serve/[...path].ts'];

const readRoute = (route: string) => stripComments(readFileSync(path.join(API_DIR, route), 'utf8'));

/** A post-cutoff key holding every ordinary scope except the route's own. */
const everyOtherScope = (declared: readonly ApiKeyScope[]) =>
  Object.values(ApiKeyScope).filter(scope => !declared.includes(scope) && !CONFINED_API_KEY_SCOPES.includes(scope));

describe.each(Object.entries(ROUTE_SCOPES))('%s', (route, expected) => {
  const code = readRoute(route);
  const doors = doorSitesIn(code);

  it('declares exactly its scopes on one baseApi door, grandfathering legacy keys', () => {
    expect(doors).toHaveLength(1);
    expect([...doors[0].scopes].sort()).toEqual([...expected].sort());
    expect(code).toMatch(/baseApi\(\{[^)]*grandfatherLegacyKeys: true,?\s*\}\)/);
  });

  it('refuses a current key that holds every other ordinary scope', () => {
    const declared = [...doors[0].scopes];
    expect(decideScopeGate(declared, everyOtherScope(declared), NO_STAGING).outcome).toBe('deny');
  });

  it.each(expected)('admits a current key holding only %s', scope => {
    expect(decideScopeGate([...doors[0].scopes], [scope], NO_STAGING).outcome).toBe('allow');
  });

  it('admits an under-scoped legacy key only through the grandfather window', () => {
    const declared = [...doors[0].scopes];
    expect(decideScopeGate(declared, [A.READ_FILES], NO_STAGING).outcome).toBe('deny');
    expect(decideScopeGate(declared, [A.READ_FILES], NO_STAGING, undefined, { grandfathered: true }).outcome).toBe(
      'legacyAllow'
    );
  });
});

/** Scopes a connected-app key can hold (pages/api/oauth/ai-token.ts mints them). */
const EXCHANGE_KEY_SCOPES: readonly ApiKeyScope[] = [A.ME_READ, A.AI_GENERATE];
// A router method link starts its line (`  .get(`) or follows the options object (`}).get(`).
const METHOD_LINK = /(?:^\s*|\}\))\.(?:get|post|put|patch|delete)\s*(?:<[^(]*>)?\s*\(/gm;
const EXCHANGE_REFUSAL = /\bif \(refuseExchangeKey\(req, res\)\) return;/g;

describe.each(
  Object.entries(ROUTE_SCOPES).filter(([, scopes]) => scopes.some(scope => EXCHANGE_KEY_SCOPES.includes(scope)))
)('%s', route => {
  // The inventory test checks the refusal per file; a mixed route needs one in every method.
  it('refuses a connected-app key in every method handler', () => {
    const code = readRoute(route);
    expect(code.match(EXCHANGE_REFUSAL)?.length).toBe(code.match(METHOD_LINK)?.length);
  });
});

describe.each(SHIM_ROUTES)('%s', route => {
  it('gates its API-key shim on artifacts:publish or admin and grandfathers legacy keys', () => {
    const code = readRoute(route);
    expect(code).toMatch(
      /(createOptionalAuth|apiKeyAuth)\(\s*\[ApiKeyScope\.ARTIFACTS_PUBLISH, ApiKeyScope\.ADMIN\],(\s*undefined,)?\s*\{\s*grandfatherLegacyKeys:\s*true,?\s*\}\s*\)/
    );
    expect(code).not.toMatch(/\.use\(\s*optionalAuth\s*\)|apiKeyAuth\(\s*\)/);
  });
});
