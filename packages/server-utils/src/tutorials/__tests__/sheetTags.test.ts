import { describe, expect, it } from 'vitest';
import { isCoreTutorialSheetNamespace, isCoreTutorialSheetTag } from '../sheetTags';

const DIGEST = '0123456789abcdef';

describe('isCoreTutorialSheetTag', () => {
  it("takes the copy tag of a core module and either kind of content tag for core's own", () => {
    expect(isCoreTutorialSheetTag('tutorial:projects')).toBe(true);
    expect(isCoreTutorialSheetTag(`tutorial-csv:${DIGEST}`)).toBe(true);
    expect(isCoreTutorialSheetTag(`tutorial-media:${DIGEST}`)).toBe(true);
  });

  it("leaves a user's own tags of a similar shape alone", () => {
    expect(isCoreTutorialSheetTag('tutorial:my-notes')).toBe(false);
    expect(isCoreTutorialSheetTag('tutorial-media:holiday')).toBe(false);
    expect(isCoreTutorialSheetTag(`tutorial-video:${DIGEST}`)).toBe(false);
  });
});

describe('isCoreTutorialSheetNamespace', () => {
  it('names the namespaces core writes under', () => {
    expect(['tutorial', 'tutorial-csv', 'tutorial-media'].map(isCoreTutorialSheetNamespace)).toEqual([
      true,
      true,
      true,
    ]);
    expect(isCoreTutorialSheetNamespace('tutorials')).toBe(false);
  });
});
