// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { dismissFilesIntro, filesIntroVisible, initFilesIntro, recordFilesVisit } from './filesIntro';

afterEach(() => {
  window.localStorage.clear();
  vi.restoreAllMocks();
});

describe('the Files intro', () => {
  it('is never shown to a fresh profile', () => {
    const intro = initFilesIntro();
    expect(filesIntroVisible(intro)).toBe(false);
    // Written before the shell saves a place, so the next launch stays ineligible.
    window.localStorage.setItem('b4m.chat.places', JSON.stringify({ place: 'chat' }));
    expect(filesIntroVisible(initFilesIntro())).toBe(false);
  });

  it('shows on three visits for a profile that had a saved place', () => {
    window.localStorage.setItem('b4m.chat.places', JSON.stringify({ place: 'library' }));
    let intro = initFilesIntro();
    expect(filesIntroVisible(intro)).toBe(true);
    for (let visit = 1; visit <= 3; visit++) {
      intro = recordFilesVisit(intro);
      expect(filesIntroVisible(intro)).toBe(true);
    }
    intro = recordFilesVisit(intro);
    expect(filesIntroVisible(intro)).toBe(false);
    expect(filesIntroVisible(initFilesIntro())).toBe(false);
  });

  it('goes away for good once dismissed', () => {
    window.localStorage.setItem('b4m.chat.places', JSON.stringify({ place: 'chat' }));
    const intro = dismissFilesIntro(initFilesIntro());
    expect(filesIntroVisible(intro)).toBe(false);
    expect(filesIntroVisible(initFilesIntro())).toBe(false);
  });

  it('never shows when storage is blocked', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    expect(filesIntroVisible(initFilesIntro())).toBe(false);
  });
});
