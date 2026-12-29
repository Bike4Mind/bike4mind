import { describe, expect, it } from 'vitest';
import { townFrameMessageSchema, withoutEmails } from './town';

describe('withoutEmails', () => {
  it.each([
    ['Sam <sam@example.com>', 'Sam <[email]>'],
    ['sam@example.com, kim@mail.example.co', '[email], [email]'],
    ['sam@example.com@kim@example.com', '[email]@[email]'],
    [`${'a'.repeat(200)}@example.com`, '[email]'],
    ['sam@ex_ample.com', '[email]'],
    ['sam@localhost', '[email]'],
    ['Co-authored-by: Sam <sam@Mac-Pro>', 'Co-authored-by: Sam <[email]>'],
    ['https://example.com/u/sam%40example.com?x=1', 'https://example.com/u/[email]?x=1'],
    ['https://example.com/?user=sam%40example.com&x=1', 'https://example.com/?user=[email]&x=1'],
  ])('replaces the address in %s', (text, expected) => {
    expect(withoutEmails(text)).toBe(expected);
  });

  it.each([
    'Bump pkg@1.2.3',
    'Bump @scope/pkg@2.0.0-beta.1 to pkg@latest',
    'https://registry.example.com/%40scope%2Fpkg',
    'see @example.com',
    'a @ b',
    '',
  ])('leaves %s alone', text => {
    expect(withoutEmails(text)).toBe(text);
  });

  it('reads long unbroken text in one pass', () => {
    for (const text of ['a'.repeat(4_000_000), '@'.repeat(1_000_000), 'a@'.repeat(1_000_000), 'a%40'.repeat(500_000)]) {
      const started = performance.now();
      expect(withoutEmails(text)).toBe(text);
      expect(performance.now() - started).toBeLessThan(500);
    }
  });
});

describe('a portrait message', () => {
  it('passes a login main will refuse, so it is answered, but not one of any length', () => {
    const asked = (login: string) =>
      townFrameMessageSchema.safeParse({ town: 1, kind: 'portrait', id: 'p1', login }).success;
    expect(asked('not a login')).toBe(true);
    expect(asked('a'.repeat(257))).toBe(false);
  });
});
