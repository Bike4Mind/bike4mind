import { describe, expect, it } from 'vitest';
import { buildEditDiff } from './editDiff';

describe('buildEditDiff', () => {
  it.each([
    ['with a final line break', '\n'],
    ['without a final line break', ''],
  ])('puts a removed and an added line on their own lines %s', (_, end) => {
    expect(buildEditDiff(`The sky is green.${end}`, `The sky is blue.${end}`)).toEqual({
      additions: 1,
      deletions: 1,
      changes: 2,
      hunks: '- The sky is green.\n+ The sky is blue.',
    });
  });

  it('does not count an unchanged last line when only the original ends with a line break', () => {
    expect(buildEditDiff('a\nb\nc\n', 'A\nb\nc')).toEqual({
      additions: 1,
      deletions: 1,
      changes: 2,
      hunks: '- a\n+ A\n  b\n  c',
    });
  });

  it('separates context lines from the changes around them', () => {
    expect(buildEditDiff('top\nold\nbottom\n', 'top\nnew\nbottom\n').hunks).toBe('  top\n- old\n+ new\n  bottom');
  });

  it('keeps blank lines inside a change', () => {
    expect(buildEditDiff('a\n', 'a\nb\n\nc\n').hunks).toBe('  a\n+ b\n+ \n+ c');
  });

  it('shortens a long unchanged run to its first and last three lines', () => {
    const context = ['1', '2', '3', '4', '5', '6', '7'].join('\n');
    expect(buildEditDiff(`${context}\nold`, `${context}\nnew`).hunks).toBe(
      ['  1', '  2', '  3', '  ...', '  5', '  6', '  7', '- old', '+ new'].join('\n')
    );
  });

  it('is empty of changes for identical text', () => {
    expect(buildEditDiff('same', 'same')).toEqual({ additions: 0, deletions: 0, changes: 0, hunks: '  same' });
  });
});
