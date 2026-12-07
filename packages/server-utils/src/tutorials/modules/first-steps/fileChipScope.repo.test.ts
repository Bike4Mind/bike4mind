import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { GROUNDED_ANSWERS_STEPS } from '../grounded-answers/steps';
import { FIRST_STEPS_STEPS } from './steps';

// The steps that ask about a file just added scope their anchor to the composer with its status line, so the card
// leaves the "1 notebook file" chip in view. Only this ties that scope to the client: a renamed testid would drop
// the chip from the card's target with every placement test still green.
const repoRoot = path.resolve(__dirname, '../../../../../..');
const SESSION_BOTTOM = 'apps/client/app/components/Session/SessionBottom/SessionBottom.tsx';

function sessionBottomHas(pattern: string): boolean {
  try {
    execFileSync('git', ['grep', '-q', '-F', pattern, '--', SESSION_BOTTOM], { cwd: repoRoot });
    return true;
  } catch (error) {
    // git grep exits 1 when nothing matches; anything else is a real failure.
    if ((error as { status?: number }).status === 1) return false;
    throw error;
  }
}

const scopes = [
  FIRST_STEPS_STEPS.find(step => step.id === 'first-steps-ask-file')!.anchorScope,
  GROUNDED_ANSWERS_STEPS.find(step => step.id === 'grounded-answers-ask')!.anchorScope,
];

describe('the ask-about-a-file steps', () => {
  it.each(scopes)('scope "%s" names the session bottom that holds the status line', scope => {
    const testId = /^\[data-testid="([^"]+)"\]$/.exec(scope ?? '')?.[1];
    expect(testId).toBe('session-bottom');
    expect(sessionBottomHas(`data-testid="${testId}"`)).toBe(true);
  });
});
