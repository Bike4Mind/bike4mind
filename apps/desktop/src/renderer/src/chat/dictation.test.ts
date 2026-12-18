import { describe, expect, it } from 'vitest';
import {
  dictationEdit,
  dictationProblemColor,
  dictationProblemText,
  dictationSettingsLabel,
  formatElapsed,
  nearDictationCap,
} from './dictation';

describe('formatElapsed', () => {
  it('shows minutes and zero-padded seconds', () => {
    expect(formatElapsed(0)).toBe('0:00');
    expect(formatElapsed(9)).toBe('0:09');
    expect(formatElapsed(75)).toBe('1:15');
    expect(formatElapsed(300)).toBe('5:00');
  });
});

describe('nearDictationCap', () => {
  it('turns on for the last 30 seconds before 5:00', () => {
    expect(nearDictationCap(269)).toBe(false);
    expect(nearDictationCap(270)).toBe(true);
  });
});

describe('dictationEdit', () => {
  it('inserts at an empty draft without a space', () => {
    expect(dictationEdit('', 0, 0, ' hello ')).toEqual({
      start: 0,
      end: 0,
      insert: 'hello',
      selectionStart: 5,
      selectionEnd: 5,
    });
  });

  it('adds a space when the caret follows text, and none after whitespace', () => {
    expect(dictationEdit('Hi', 2, 2, 'there').insert).toBe(' there');
    expect(dictationEdit('Hi ', 3, 3, 'there').insert).toBe('there');
    expect(dictationEdit('Hi\n', 3, 3, 'there').insert).toBe('there');
  });

  it('replaces a selection and puts the caret after the transcript', () => {
    expect(dictationEdit('one two three', 4, 7, 'x')).toEqual({
      start: 4,
      end: 7,
      insert: 'x',
      selectionStart: 5,
      selectionEnd: 5,
    });
  });
});

describe('problem copy', () => {
  it('names the OS page for each platform and offers a button only where there is one', () => {
    expect(dictationProblemText('permission-denied', 'mac')).toContain(
      'System Settings > Privacy & Security > Microphone'
    );
    expect(dictationProblemText('permission-denied', 'windows')).toContain(
      'Settings > Privacy & security > Microphone'
    );
    expect(dictationSettingsLabel('mac')).toBe('Open System Settings');
    expect(dictationSettingsLabel('windows')).toBe('Open Settings');
    expect(dictationSettingsLabel('other')).toBeNull();
  });

  it('is a warning for what the user can fix and danger for the service failing', () => {
    expect(dictationProblemColor('permission-denied')).toBe('warning');
    expect(dictationProblemColor('no-microphone')).toBe('warning');
    expect(dictationProblemColor('nothing-heard')).toBe('warning');
    expect(dictationProblemColor('transcription-failed')).toBe('danger');
    expect(dictationProblemColor('no-credits')).toBe('danger');
  });
});
