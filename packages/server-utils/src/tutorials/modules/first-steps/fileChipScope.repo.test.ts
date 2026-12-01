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

const scopes = [
  FIRST_STEPS_STEPS.find(step => step.id === 'first-steps-ask-file')!.anchorScope,
  GROUNDED_ANSWERS_STEPS.find(step => step.id === 'grounded-answers-ask')!.anchorScope,
];

describe('the ask-about-a-file steps', () => {
  it.each(scopes)('scope "%s" names the session bottom that holds the status line', scope => {
    const testId = /^\[data-testid="([^"]+)"\]$/.exec(scope ?? '')?.[1];
    expect(testId).toBe('session-bottom');
    const found = execFileSync('git', ['grep', '-c', `data-testid="${testId}"`, '--', SESSION_BOTTOM], {
      cwd: repoRoot,
      encoding: 'utf8',
    });
    expect(found.trim()).not.toBe('');
  });
});
