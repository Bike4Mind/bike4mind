import { isValidElement, type ReactNode } from 'react';
import { describe, expect, it } from 'vitest';
import { highlightTextSearch } from './highlight';

const shape = (parts: ReactNode) =>
  (parts as ReactNode[]).map(part =>
    isValidElement<{ children: ReactNode }>(part) ? ['mark', part.props.children] : part
  );

describe('highlightTextSearch', () => {
  it('marks a literal match and keeps the surrounding text', () => {
    expect(shape(highlightTextSearch('find the needle here', 'needle'))).toEqual([
      'find the ',
      ['mark', 'needle'],
      ' here',
    ]);
  });

  it('matches case-insensitively and keeps the original casing', () => {
    expect(shape(highlightTextSearch('Needle needle NEEDLE', 'needle'))).toEqual([
      '',
      ['mark', 'Needle'],
      ' ',
      ['mark', 'needle'],
      ' ',
      ['mark', 'NEEDLE'],
      '',
    ]);
  });

  it.each([
    ['a.b', 'a.b axb', ['', ['mark', 'a.b'], ' axb']],
    ['a-b', 'a-b a b', ['', ['mark', 'a-b'], ' a b']],
    ['why?', 'why? wh', ['', ['mark', 'why?'], ' wh']],
    ['hi!', 'oh hi! hi', ['oh ', ['mark', 'hi!'], ' hi']],
    ['1,000', 'paid 1,000 or 1000', ['paid ', ['mark', '1,000'], ' or 1000']],
  ])('treats %j as literal text, not as a pattern', (search, text, expected) => {
    expect(shape(highlightTextSearch(text, search))).toEqual(expected);
  });

  it.each([
    ['caf\u00e9', 'a caf\u00e9 stop', ['a ', ['mark', 'caf\u00e9'], ' stop']],
    ["don't", "I don't know", ['I ', ['mark', "don't"], ' know']],
    ['10:30', 'at 10:30 sharp', ['at ', ['mark', '10:30'], ' sharp']],
    ['zebracorn:', 'zebracorn: here', ['', ['mark', 'zebracorn:'], ' here']],
    ['"quoted"', 'say "quoted" now', ['say ', ['mark', '"quoted"'], ' now']],
    ['a+b', 'a+b (c)', ['', ['mark', 'a+b'], ' (c)']],
    ['(c)', 'a+b (c)', ['a+b ', ['mark', '(c)'], '']],
    ['\u{1F600}', 'hi \u{1F600} there', ['hi ', ['mark', '\u{1F600}'], ' there']],
  ])('highlights %j even though it has characters outside plain ASCII words', (search, text, expected) => {
    expect(shape(highlightTextSearch(text, search))).toEqual(expected);
  });

  it('compares against the truncated query when the search exceeds the length cap', () => {
    const long = 'a'.repeat(150);
    expect(shape(highlightTextSearch(`x ${'a'.repeat(100)} y`, long))).toEqual(['x ', ['mark', 'a'.repeat(100)], ' y']);
  });

  it('marks exactly what the pattern matched, even where lowercasing disagrees', () => {
    expect(shape(highlightTextSearch('\u03bb\u03cc\u03b3\u03bf\u03c2', '\u03c3'))).toEqual([
      '\u03bb\u03cc\u03b3\u03bf',
      ['mark', '\u03c2'],
      '',
    ]);
    expect(shape(highlightTextSearch('k', '\u212a'))).toEqual(['k']);
  });

  it('does not cut an emoji in half when truncating the query', () => {
    const head = 'a'.repeat(99);
    expect(shape(highlightTextSearch(`${head}\u{1F600}`, `${head}\u{1F600}x`))).toEqual([
      '',
      ['mark', `${head}\u{1F600}`],
      '',
    ]);
  });

  it('returns the node untouched when there is nothing to search for', () => {
    expect(highlightTextSearch('text', '')).toBe('text');
    expect(highlightTextSearch('text')).toBe('text');
  });

  it('marks inside each string child of an array and passes non-strings through', () => {
    const element = <b>bold</b>;
    const result = highlightTextSearch(['one two', element, 'two'], 'two') as ReactNode[];
    expect(shape(result.slice(0, 3))).toEqual(['one ', ['mark', 'two'], '']);
    expect(result[3]).toBe(element);
    expect(shape(result.slice(4))).toEqual(['', ['mark', 'two'], '']);
  });
});
