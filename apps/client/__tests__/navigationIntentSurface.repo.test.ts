import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';

// The generated navigable-views module is server-side data; importing it from the SPA can pull
// server-only code into the client bundle in overlay-hydrated builds.
const FORBIDDEN = '@bike4mind/server-utils/premium-generated/premiumNavigableViews';

describe('client navigable views import guard', () => {
  it('no apps/client/app file imports the generated navigable views module', () => {
    const clientApp = join(__dirname, '../app');
    let hits = '';
    try {
      hits = execFileSync('git', ['grep', '-n', '-F', FORBIDDEN, '--', '.'], { cwd: clientApp, encoding: 'utf8' });
    } catch (error) {
      // git grep exits 1 when nothing matches
      if ((error as { status?: number }).status !== 1) throw error;
    }
    expect(hits.trim().split('\n').filter(Boolean)).toEqual([]);
  });
});
