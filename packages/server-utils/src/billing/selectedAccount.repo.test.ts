import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();

/** Web server files matching the pattern, tests left out. */
const filesMatching = (pattern: string): string[] => {
  try {
    return execFileSync(
      'git',
      ['grep', '--untracked', '-lE', pattern, '--', 'apps/client/pages', 'apps/client/server'],
      {
        cwd: root,
        encoding: 'utf8',
      }
    )
      .trim()
      .split('\n')
      .filter(file => /\.tsx?$/.test(file) && !/\.test\.tsx?$/.test(file) && !/\/__tests?__\//.test(file));
  } catch (error) {
    // git grep exits 1 when nothing matches.
    if ((error as { status?: number }).status === 1) return [];
    throw error;
  }
};
const read = (file: string) => readFileSync(join(root, file), 'utf8');

/**
 * Files that may pick a payer without the account selected in the web client, with the reason. A new paid
 * route resolves it with resolveRequestPayer, or lets the request-scoped billing helpers do it.
 */
const SYNC_RESOLVER_ALLOWED: Record<string, string> = {
  'apps/client/pages/api/v1/client-config.ts': 'describes an account and spends nothing',
  'apps/client/pages/api/v1/models.ts': 'lists models and spends nothing',
};
const OWNER_METER_ALLOWED: Record<string, string> = {
  'apps/client/server/tools/ModalManagementToolServer.ts': 'admin chat tool with no request in reach',
};

describe('web routes bill the account selected in the web client', () => {
  it('never use the resolver that skips the selection', () => {
    expect(filesMatching('billing/resolveRequestBillingOrgId|resolvePayerWithoutSelection')).toEqual(
      Object.keys(SYNC_RESOLVER_ALLOWED).sort()
    );
  });

  it('resolve the selection wherever they check or meter an owner instead of the request', () => {
    const ownerBilled = filesMatching('(assertOwnerCanAfford|createCompletionMeter)\\(');
    expect(ownerBilled.length).toBeGreaterThan(1);
    const unresolved = ownerBilled.filter(file => !/resolve(Selected|Request)\w*\(req/.test(read(file)));
    expect(unresolved).toEqual(Object.keys(OWNER_METER_ALLOWED).sort());
  });

  it('resolve the selection wherever a person starts a research run', () => {
    const starters = filesMatching('researchTaskJobsStartedFrom\\(');
    expect(starters.length).toBeGreaterThan(0);
    for (const file of starters) {
      expect(read(file), file).toMatch(/researchTaskJobsStartedFrom\(requestOrigin\(req\), \w+\)/);
    }
  });
});
