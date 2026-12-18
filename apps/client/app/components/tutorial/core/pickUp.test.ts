import { afterEach, describe, expect, it } from 'vitest';
import type { TutorialStep } from '@bike4mind/common';
import { ARTIFACTS_STEPS } from '@bike4mind/server-utils/tutorials/modules/artifacts/steps';
import { FIRST_STEPS_STEPS } from '@bike4mind/server-utils/tutorials/modules/first-steps/steps';
import { GROUNDED_ANSWERS_STEPS } from '@bike4mind/server-utils/tutorials/modules/grounded-answers/steps';
import { PROJECTS_STEPS } from '@bike4mind/server-utils/tutorials/modules/projects/steps';
import { SWITCHING_MODELS_STEPS } from '@bike4mind/server-utils/tutorials/modules/switching-models/steps';
import { isNotebookPath, pickUpStep, readTabWalk, writeTabWalk } from './pickUp';

const point = (id: string, anchor?: string): TutorialStep => ({ id, type: 'point', body: '', anchor });

afterEach(() => sessionStorage.clear());

describe('pickUpStep', () => {
  it('starts a walk with no saved position on its first step', () => {
    const steps = [point('a', 'x'), point('b', 'y')];
    expect(pickUpStep(steps, undefined)).toEqual({ step: steps[0], earlier: false });
    expect(pickUpStep(steps, '')).toEqual({ step: steps[0], earlier: false });
  });

  it('finds nothing for a saved step the module no longer has', () => {
    expect(pickUpStep([point('a', 'x')], 'gone')).toBeUndefined();
  });

  it('goes back over dialog steps to the step that opens the dialog', () => {
    const steps = [point('open', 'btn'), point('dialog'), point('dialog-2')];
    expect(pickUpStep(steps, 'dialog-2')).toEqual({ step: steps[0], earlier: true });
  });

  it('stays on a dialog step when going back would land on a spent recorded turn', () => {
    const steps: TutorialStep[] = [{ id: 'p', type: 'prompt', body: '', turn: 0, prompt: 'Hi' }, point('dialog')];
    expect(pickUpStep(steps, 'dialog')).toEqual({ step: steps[1], earlier: false });
  });

  const tours: [string, readonly TutorialStep[]][] = [
    ['first-steps', FIRST_STEPS_STEPS],
    ['grounded-answers', GROUNDED_ANSWERS_STEPS],
    ['artifacts', ARTIFACTS_STEPS],
    ['switching-models', SWITCHING_MODELS_STEPS],
    ['projects', PROJECTS_STEPS],
  ];

  it.each(tours)('picks every step of %s up at a step a reload can show', (_, steps) => {
    for (const saved of steps) {
      const picked = pickUpStep(steps, saved.id)!;
      const isDialog = (saved.type === 'point' || saved.type === 'guided-point') && !saved.anchor;
      // A notebook tour has no dialog steps, so its reload stays exactly where it was.
      expect(picked.earlier).toBe(isDialog);
      if (isDialog) expect(picked.step.anchor).toBeDefined();
      else expect(picked.step).toBe(saved);
    }
  });
});

describe('the tab walk', () => {
  it('round-trips through session storage and clears', () => {
    writeTabWalk({ moduleId: 'projects', sessionId: 's1' });
    expect(readTabWalk()).toEqual({ moduleId: 'projects', sessionId: 's1' });
    writeTabWalk(null);
    expect(readTabWalk()).toBeNull();
  });

  it.each(['not json', '42', '{"moduleId":"projects"}', '{"moduleId":1,"sessionId":"s1"}'])(
    'reads %s as no walk',
    stored => {
      sessionStorage.setItem('b4m-core-tutorial-walk', stored);
      expect(readTabWalk()).toBeNull();
    }
  );
});

describe('isNotebookPath', () => {
  it.each([
    ['/new', true],
    ['/notebooks/s1', true],
    ['/notebooks/s1/', true],
    ['/notebooks', false],
    ['/projects', false],
    ['/projects/p1', false],
    ['/newsletter', false],
  ])('%s is a notebook path: %s', (path, expected) => {
    expect(isNotebookPath(path)).toBe(expected);
  });
});
