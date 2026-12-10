import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildApiRouteInventory, DEFAULT_OUTPUT } from './apiRouteInventoryDocument';
import { ROOT } from './apiRouteSources';

describe('docs/api-route-inventory.md', () => {
  it('matches a fresh generation', () => {
    const committed = readFileSync(path.join(ROOT, DEFAULT_OUTPUT), 'utf8');
    // Not toBe(): a 1400-row diff of two strings is unreadable. The fix is one command.
    expect(
      buildApiRouteInventory().markdown === committed,
      `${DEFAULT_OUTPUT} is stale. Run: pnpm --filter @bike4mind/scripts api-routes:inventory`
    ).toBe(true);
  });

  it('returns the per-area summary the generator prints', () => {
    expect(buildApiRouteInventory().summary).toMatch(/^\d+ routes: \d+ contracted, /);
  });
});
