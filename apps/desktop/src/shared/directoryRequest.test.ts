import { describe, expect, it } from 'vitest';
import { grantedRowLabel, parseDirectoryOutcome } from './directoryRequest';

describe('grantedRowLabel', () => {
  const folder = '~/.claude/skills';

  it('is unchanged with no linked locations', () => {
    expect(grantedRowLabel(folder, undefined)).toBe('Added ~/.claude/skills');
    expect(grantedRowLabel(folder, [])).toBe('Added ~/.claude/skills');
  });

  it('names one linked location', () => {
    expect(grantedRowLabel(folder, ['/nix/store/a/SKILL.md'])).toBe(
      'Added ~/.claude/skills (also reads 1 linked location: /nix/store/a/SKILL.md)'
    );
  });

  it('names two or three, in alphabetical order', () => {
    expect(grantedRowLabel(folder, ['/b', '/a'])).toBe(
      'Added ~/.claude/skills (also reads 2 linked locations: /a, /b)'
    );
    expect(grantedRowLabel(folder, ['/c', '/b', '/a'])).toBe(
      'Added ~/.claude/skills (also reads 3 linked locations: /a, /b, /c)'
    );
  });

  it('names the first three and counts the rest from four on', () => {
    expect(grantedRowLabel(folder, ['/d', '/c', '/b', '/a', '/e'])).toBe(
      'Added ~/.claude/skills (also reads 5 linked locations: /a, /b, /c, and 2 more)'
    );
  });
});

describe('parseDirectoryOutcome', () => {
  it('keeps the linked locations of a grant and drops everything else', () => {
    expect(parseDirectoryOutcome({ status: 'granted', linked: ['/a', 3] })).toEqual({
      status: 'granted',
      linked: ['/a'],
    });
    expect(parseDirectoryOutcome({ status: 'granted', linked: [] })).toEqual({ status: 'granted' });
    expect(parseDirectoryOutcome({ status: 'bogus' })).toBeNull();
  });
});
