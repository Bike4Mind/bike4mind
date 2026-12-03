import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { PROJECT_NAME_REQUIRED_MESSAGE, ProjectNameSchema } from './projectPublic';

const cp = (...codePoints: number[]) => String.fromCodePoint(...codePoints);

describe('ProjectNameSchema', () => {
  it('reports an empty name once', () => {
    const result = ProjectNameSchema.safeParse('');
    expect(result.success).toBe(false);
    expect(result.error?.issues.map(issue => issue.message)).toEqual([PROJECT_NAME_REQUIRED_MESSAGE]);
  });

  it.each([
    ['spaces', '  '],
    ['tab and newline', '\t\n'],
    ['no-break and ideographic space', cp(0xa0, 0x3000)],
    ['zero-width space', cp(0x200b)],
    ['zero-width joiner and non-joiner', cp(0x200d, 0x200c)],
    ['word joiner', cp(0x2060)],
    ['soft hyphen', cp(0xad)],
    ['byte order mark', cp(0xfeff)],
    ['Mongolian vowel separator', cp(0x180e)],
    ['Hangul filler', cp(0x3164)],
    ['braille blank', cp(0x2800)],
    ['NUL and unit separator', cp(0x0, 0x1f)],
    ['variation selector', cp(0xfe0f)],
    ['tag characters', cp(0xe0041, 0xe0042)],
  ])('rejects a name of only %s with a single issue', (_label, name) => {
    const result = ProjectNameSchema.safeParse(name);
    expect(result.success).toBe(false);
    expect(result.error?.issues.map(issue => issue.message)).toEqual([PROJECT_NAME_REQUIRED_MESSAGE]);
  });

  it.each([
    ['plain', 'Foo'],
    ['padded', ' Foo '],
    ['invisible prefix', `${cp(0x200b)}a`],
    ['emoji', cp(0x1f600)],
    ['flag with tag sequence', cp(0x1f3f4, 0xe0067, 0xe0062, 0xe007f)],
    ['CJK', cp(0x4e2d)],
  ])('accepts a %s name unchanged', (_label, name) => {
    expect(ProjectNameSchema.parse(name)).toBe(name);
  });

  it('emits a pattern that also compiles with the unicode flag and accepts visible names', () => {
    const { pattern } = z.toJSONSchema(ProjectNameSchema) as { pattern: string };
    const unicodePattern = new RegExp(pattern, 'u');
    for (const name of ['Foo', cp(0x4e2d), cp(0x5e9), `e${cp(0x301)}`, cp(0x1f600)]) {
      expect(unicodePattern.test(name)).toBe(true);
    }
    expect(unicodePattern.test('  ')).toBe(false);
  });
});
