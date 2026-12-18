import { describe, expect, it } from 'vitest';
import { initialsOf } from './useCollaborator';

describe('initialsOf', () => {
  it('takes the first letters of the first two parts', () => {
    expect(initialsOf('Anna Reyes')).toBe('AR');
    expect(initialsOf('anna.reyes@example.com')).toBe('AR');
    expect(initialsOf('victor')).toBe('V');
  });

  it('answers ? when there is no name', () => {
    expect(initialsOf('')).toBe('?');
    expect(initialsOf(undefined)).toBe('?');
    expect(initialsOf('  ')).toBe('?');
  });
});
