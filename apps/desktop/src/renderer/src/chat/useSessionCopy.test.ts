import { describe, expect, it } from 'vitest';
import { baseName, revealLabel } from './useSessionCopy';

describe('baseName', () => {
  it('takes the file name from a POSIX or a Windows path', () => {
    expect(baseName('/Users/someone/Downloads/Alpha.docx')).toBe('Alpha.docx');
    expect(baseName('C:\\Users\\someone\\Downloads\\Alpha.docx')).toBe('Alpha.docx');
    expect(baseName('Alpha.md')).toBe('Alpha.md');
  });
});

describe('revealLabel', () => {
  it('says Finder on macOS and folder elsewhere', () => {
    expect(revealLabel(true)).toBe('Show in Finder');
    expect(revealLabel(false)).toBe('Show in folder');
  });
});
