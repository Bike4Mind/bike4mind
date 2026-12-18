import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { DEEP_RESEARCH_STEPS } from './steps';

// The draft validator treats any anchor a shipped module uses as known, so only this ties the walk to the
// client: a renamed testid or label would otherwise drop the ring or the dock clearance with every test green.
const repoRoot = path.resolve(__dirname, '../../../../../..');
const CLIENT_APP = 'apps/client/app';

function clientHas(pattern: string): boolean {
  try {
    execFileSync('git', ['grep', '-q', '-E', pattern, '--', CLIENT_APP, ':!*.test.*'], { cwd: repoRoot });
    return true;
  } catch (error) {
    // git grep exits 1 when nothing matches; anything else is a real failure.
    if ((error as { status?: number }).status === 1) return false;
    throw error;
  }
}

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const testIdsOf = (selector: string) => [...selector.matchAll(/\[data-testid="([^"]+)"\]/g)].map(match => match[1]);

const usedTestIds = [
  ...new Set(
    DEEP_RESEARCH_STEPS.flatMap(step => [
      ...(step.anchor ? [step.anchor] : []),
      ...testIdsOf(step.anchorScope ?? ''),
      ...testIdsOf(step.avoid ?? ''),
    ])
  ),
];

describe('the deep-research tutorial selectors', () => {
  it('reads every avoid selector as data-testid matches', () => {
    for (const step of DEEP_RESEARCH_STEPS.filter(s => s.avoid)) {
      expect(testIdsOf(step.avoid!), step.id).not.toEqual([]);
    }
  });

  it.each(usedTestIds)('finds testid "%s" in the client', id => {
    expect(clientHas(`data-testid=["']${escape(id)}["']`)).toBe(true);
  });
});
