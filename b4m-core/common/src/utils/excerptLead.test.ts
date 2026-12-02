import { describe, expect, it } from 'vitest';
import { excerptLead } from './excerptLead';

const PARAGRAPH =
  'Coastal erosion rates along the northern shore doubled over the last decade. Researchers attribute the change to stronger storms. A third sentence follows here.';

describe('excerptLead', () => {
  it.each([
    [
      'plain paragraph',
      PARAGRAPH,
      'Coastal erosion rates along the northern shore doubled over the last decade. Researchers attribute the change to stronger storms.',
    ],
    [
      'nav boilerplate before the paragraph',
      `Skip to content\nMenu\nHome | News | About\n${PARAGRAPH}`,
      'Coastal erosion rates along the northern shore doubled over the last decade. Researchers attribute the change to stronger storms.',
    ],
    [
      'blank lines and CRLF',
      `Menu\r\n\r\nSign in\r\n\r\n${PARAGRAPH}`,
      'Coastal erosion rates along the northern shore doubled over the last decade. Researchers attribute the change to stronger storms.',
    ],
    [
      'a single-sentence paragraph',
      'Skip to content\nThis one sentence is long enough to count as the first real paragraph of the page.',
      'This one sentence is long enough to count as the first real paragraph of the page.',
    ],
    [
      'sentence wrapped across lines',
      'Home\nCoastal erosion rates along the northern shore have doubled over the last\ndecade. Researchers attribute it to storms.',
      'Coastal erosion rates along the northern shore have doubled over the last decade. Researchers attribute it to storms.',
    ],
  ])('%s', (_name, input, expected) => {
    expect(excerptLead(input)).toBe(expected);
  });

  it('falls back to the first 300 characters when no line reads like prose', () => {
    const nav = Array.from({ length: 200 }, (_, i) => `Item ${i}`).join('\n');
    const result = excerptLead(`  ${nav}`);
    expect(result).toHaveLength(300);
    expect(result.startsWith('Item 0')).toBe(true);
  });

  it('returns an empty string for blank input', () => {
    expect(excerptLead('  \n ')).toBe('');
  });

  it('caps a long lead near 400 characters on a word boundary', () => {
    const long = `${'word '.repeat(150)}end.`;
    const result = excerptLead(long);
    expect(result.length).toBeLessThanOrEqual(400);
    expect(result.endsWith('word')).toBe(true);
  });
});
