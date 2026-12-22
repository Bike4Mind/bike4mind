import { describe, expect, it } from 'vitest';
import { citedSources, findChipMarkers, withSourcesBlock } from './replySources';
import type { TurnSource } from './webSearch';

const SOURCES: TurnSource[] = [
  { n: 1, title: 'Vitest docs', url: 'https://vitest.dev/guide/', host: 'vitest.dev' },
  { n: 2, title: 'Watch mode', url: 'https://example.org/watch', host: 'example.org' },
  { n: 3, title: 'Unused', url: 'https://unused.example/', host: 'unused.example' },
];

describe('findChipMarkers', () => {
  it('keeps prose markers and drops link labels and reference definitions', () => {
    expect(findChipMarkers('A [1] b [2](https://x.example) c\n[3]: https://y.example').map(m => m.text)).toEqual([
      '[1]',
    ]);
  });
});

describe('citedSources', () => {
  it('lists only cited sources, in number order, ignoring code', () => {
    expect(citedSources('A [2] then [1] and `[3]`', SOURCES).map(source => source.n)).toEqual([1, 2]);
    expect(citedSources('nothing', SOURCES)).toEqual([]);
  });

  it('skips link labels and reference definitions, as the chips do', () => {
    expect(citedSources('[1](https://a.example) and\n\n[2]: https://b.example', SOURCES)).toEqual([]);
  });

  it('ignores markers inside fenced code', () => {
    expect(citedSources('```\n[2]\n```', SOURCES)).toEqual([]);
  });
});

describe('withSourcesBlock', () => {
  it('appends a Sources block only when something is cited', () => {
    expect(withSourcesBlock('Fast [1].', SOURCES)).toBe(
      'Fast [1].\n\nSources:\n[1] Vitest docs - https://vitest.dev/guide/'
    );
    expect(withSourcesBlock('Plain.', SOURCES)).toBe('Plain.');
    expect(withSourcesBlock('Cited [1].', [])).toBe('Cited [1].');
  });
});
