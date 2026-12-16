import { describe, expect, it, vi } from 'vitest';
import { attachmentTokenCounter, headWithinBudget, omitEmbeddedData } from './attachmentTokenBudget';
import { CHARS_PER_TOKEN } from './contextBudget';

const oneTokenPerChar = async (text: string) => text.length;
const NO_CHAR_LIMIT = Number.MAX_SAFE_INTEGER;

describe('headWithinBudget', () => {
  it.each([
    { name: 'exactly on a window boundary', maxTokens: 8_000, expected: 8_000 },
    { name: 'part way through a window', maxTokens: 9_123, expected: 9_123 },
    { name: 'inside the first window', maxTokens: 1, expected: 1 },
    { name: 'no tokens left', maxTokens: 0, expected: 0 },
    { name: 'above the text length', maxTokens: 50_000, expected: 10_000 },
  ])('cuts at the token limit: $name', async ({ maxTokens, expected }) => {
    const { head } = await headWithinBudget(
      'x'.repeat(10_000),
      { maxChars: NO_CHAR_LIMIT, maxTokens },
      oneTokenPerChar
    );
    expect(head).toHaveLength(expected);
  });

  it.each([
    [0, 0],
    [-3, 0],
    [3.5, 3],
  ])('floors a character limit of %s to %s', async (maxChars, expected) => {
    const { head } = await headWithinBudget('x'.repeat(10), { maxChars, maxTokens: 100 }, oneTokenPerChar);
    expect(head).toHaveLength(expected);
  });

  it.each([1, 3, 3_999, 4_001])('keeps surrogate pairs whole when cut at %s', async limit => {
    const emoji = '\u{1F600}'.repeat(3_000);
    const byTokens = await headWithinBudget(emoji, { maxChars: NO_CHAR_LIMIT, maxTokens: limit }, oneTokenPerChar);
    const byChars = await headWithinBudget(emoji, { maxChars: limit, maxTokens: 100_000 }, oneTokenPerChar);
    expect(byTokens.head).toHaveLength(limit - 1);
    expect(byChars.head).toHaveLength(limit - 1);
  });
});

describe('attachmentTokenCounter', () => {
  it('estimates from characters and warns once when the tokenizer cannot load', async () => {
    const logger = { warn: vi.fn() };
    const count = attachmentTokenCounter('m', logger as never, () => {
      throw new Error('wasm missing');
    });

    expect(await count('x'.repeat(35))).toBe(35 / CHARS_PER_TOKEN);
    await count('again');
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });

  it('falls back and warns once when a count fails after earlier ones succeeded', async () => {
    const logger = { warn: vi.fn() };
    const countTokens = vi.fn().mockResolvedValueOnce(7).mockRejectedValue(new Error('encoder gone'));
    const count = attachmentTokenCounter('m', logger as never, () => ({ countTokens }) as never);

    expect(await count('first')).toBe(7);
    expect(await count('x'.repeat(35))).toBe(10);
    expect(await count('x'.repeat(35))).toBe(10);
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });
});

describe('omitEmbeddedData', () => {
  it('omits a payload of 2000 characters and keeps one of 1999', () => {
    const uri = (n: number) => `data:image/png;base64,${'A'.repeat(n)}`;
    expect(omitEmbeddedData(uri(2_000))).toEqual({ content: '[image/png data omitted]', omittedCount: 1 });
    expect(omitEmbeddedData(uri(1_999))).toEqual({ content: uri(1_999), omittedCount: 0 });
  });

  it('handles several assets and extra data URI parameters', () => {
    const payload = 'A'.repeat(2_000);
    const html = `<a href="data:image/svg+xml;charset=utf-8;base64,${payload}"></a><b src='data:font/woff2;base64,${payload}=='></b>`;
    expect(omitEmbeddedData(html)).toEqual({
      content: `<a href="[image/svg+xml data omitted]"></a><b src='[font/woff2 data omitted]'></b>`,
      omittedCount: 2,
    });
  });
});
