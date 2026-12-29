import { describe, expect, it } from 'vitest';
import { InstallAppRequestSchema } from './api';

const request = { artifact_id: 'art-1', artifact_version: 1, grants: [] };
const parse = (extra: object) => InstallAppRequestSchema.safeParse({ ...request, ...extra });

describe('InstallAppRequestSchema name and icon', () => {
  it('leaves both absent when not sent', () => {
    expect(parse({}).data).toEqual(request);
  });

  it('trims the name', () => {
    expect(parse({ name: '  Tips  ' }).data?.name).toBe('Tips');
  });

  it.each(['   ', 'a'.repeat(81), 'two\nlines'])('rejects the name %j', name => {
    expect(parse({ name }).success).toBe(false);
  });

  it.each(['\u{1F680}', '\u{2B50}', '\u{1F44D}\u{1F3FD}', '\u{1F468}\u200D\u{1F4BB}', '\u{1F1F5}\u{1F1ED}'])(
    'accepts one emoji (%s)',
    icon => {
      expect(parse({ icon }).success).toBe(true);
    }
  );

  it.each(['', 'A', '<svg>', '\u{1F680}\u{1F680}', '\u{1F680} '])('rejects the icon %j', icon => {
    expect(parse({ icon }).success).toBe(false);
  });
});
