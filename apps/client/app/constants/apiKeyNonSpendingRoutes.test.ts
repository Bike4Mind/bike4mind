// @vitest-environment node
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { CONTRACTS, NON_SPENDING_API_KEY_SCOPES } from '@bike4mind/common';
import {
  CLIENT_DIR,
  OFF_PAGES_ROUTES,
  deriveScopeEndpoints,
  normalizePath,
  parseEndpoint,
  resolvePageFile,
} from '../../scripts/apiKeyScopeRoutes';

// Only the gate lists are needed; keep dataLakeScopes from loading the services graph.
vi.mock('@bike4mind/services', () => ({}));
vi.mock('@bike4mind/server-utils/auth/turnAuth', () => ({}));

// A route file that imports one of these bills platform credits. Direct imports only: a route that
// bills through a service it calls is not seen here. (stripComments drops imports, so read raw.)
const BILLING_IMPORT =
  /from '[^']*(?:billing\/(?:meterPlatformCompletion|reserveRequestCredits|imageCreditHolds|billedWebTools)|withRequestCompletionQuota)'/;

// Billed routes a non-spending scope reaches. Each must set `spendsCredits` on its contract, so
// apiKeyAuth refuses a key narrowed to non-spending scopes (see apiKeyNonSpendingScopes.ts).
const BILLED_NON_SPENDING_ROUTES = ['POST /api/v1/sessions/semantic-search'];

function billedRoutesOpenToNonSpendingScopes(): string[] {
  const billed = new Set<string>();
  for (const endpoints of deriveScopeEndpoints(NON_SPENDING_API_KEY_SCOPES).values()) {
    for (const endpoint of endpoints) {
      const { methods, path: routePath } = parseEndpoint(endpoint)!;
      for (const method of methods) {
        const offPages = OFF_PAGES_ROUTES[`${method} ${routePath}`];
        const file = offPages ? path.join(CLIENT_DIR, offPages) : resolvePageFile(routePath);
        if (file && BILLING_IMPORT.test(readFileSync(file, 'utf8'))) {
          billed.add(`${method} ${routePath}`);
        }
      }
    }
  }
  return [...billed].sort();
}

describe('routes open to non-spending API key scopes', () => {
  it('bill credits only where the route is listed and marked spendsCredits', () => {
    // A new route here needs `spendsCredits: true` on its contract and an entry in the list above.
    expect(billedRoutesOpenToNonSpendingScopes()).toEqual(BILLED_NON_SPENDING_ROUTES);
    for (const route of BILLED_NON_SPENDING_ROUTES) {
      const { methods, path: routePath } = parseEndpoint(route)!;
      const contract = CONTRACTS.find(
        c => c.method.toUpperCase() === methods[0] && normalizePath(c.path) === normalizePath(routePath)
      );
      expect(contract?.spendsCredits, route).toBe(true);
    }
  });
});
