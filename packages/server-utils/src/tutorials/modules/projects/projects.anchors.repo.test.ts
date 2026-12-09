import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const repoRoot = path.resolve(__dirname, '../../../../../..');
const SIDENAV_NAV = 'apps/client/app/components/layouts/Notebook/Sidenav/SidenavNav.tsx';

function sidenavHas(pattern: string): boolean {
  try {
    execFileSync('git', ['grep', '-q', '-E', pattern, '--', SIDENAV_NAV], { cwd: repoRoot });
    return true;
  } catch (error) {
    // git grep exits 1 when nothing matches; anything else is a real failure.
    if ((error as { status?: number }).status === 1) return false;
    throw error;
  }
}

// These testids are built from a template in SidenavNav.tsx, so the shared anchor test cannot find them as
// literals. Bracket classes, not backslash escapes: GNU grep reads a backslash-backtick as an anchor, so that
// pattern never matches on Linux CI. Everything searches SidenavNav.tsx only: other files have their own
// `key: 'projects'` items.
describe('the projects tutorial side menu anchors', () => {
  it('finds the side menu Projects row the open step points at', () => {
    expect(sidenavHas('data-testid=[{][`]sidenav-nav-[$][{]item[.]key[}][`][}]')).toBe(true);
    expect(sidenavHas(`key: ['"]projects['"]`)).toBe(true);
  });

  // The open step follows the entry to the More menu, whose rows and button the guided step looks up by testid.
  it('finds the More menu rows and button the open step follows', () => {
    expect(sidenavHas('data-testid=[{][`]sidenav-more-[$][{]item[.]key[}][`][}]')).toBe(true);
    expect(sidenavHas(`['"]data-testid['"]: ['"]sidenav-nav-more['"]`)).toBe(true);
  });
});
