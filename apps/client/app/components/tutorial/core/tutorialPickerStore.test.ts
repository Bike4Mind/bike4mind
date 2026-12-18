import { afterEach, describe, expect, it, vi } from 'vitest';
import { writeTabWalk } from './pickUp';

afterEach(() => {
  sessionStorage.clear();
  vi.resetModules();
});

describe('tutorialPickerStore walkResuming', () => {
  it('starts true when this tab showed a walk before the reload', async () => {
    vi.resetModules();
    writeTabWalk({ moduleId: 'projects', sessionId: 's1' });
    const { useTutorialPicker } = await import('./tutorialPickerStore');
    expect(useTutorialPicker.getState().walkResuming).toBe(true);
  });

  it('starts false in a tab that showed none', async () => {
    vi.resetModules();
    sessionStorage.clear();
    const { useTutorialPicker } = await import('./tutorialPickerStore');
    expect(useTutorialPicker.getState().walkResuming).toBe(false);
  });
});
