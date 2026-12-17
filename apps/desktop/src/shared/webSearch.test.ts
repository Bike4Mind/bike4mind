import { describe, expect, it } from 'vitest';
import { TurnSourceCounter, labelSearchResults, numberTurnSources, parseWebSearchResults } from './webSearch';

const RESULT = [
  "Here's what I found:",
  '',
  '1. **Vitest docs**',
  'Testing framework.',
  'Source: [vitest.dev](https://vitest.dev/guide/)',
  '',
  '2. **Watch mode**',
  'Source: [example.org](https://example.org/watch)',
].join('\n');

describe('labelSearchResults', () => {
  it('numbers hits across searches, a repeated URL keeping its first number', () => {
    const counter = new TurnSourceCounter();
    const first = labelSearchResults(RESULT, counter);
    expect(first).toContain('[1] **Vitest docs**');
    expect(first).toContain('[2] **Watch mode**');

    const second = labelSearchResults(
      '1. **Other**\nSource: [a.dev](https://a.dev/x)\n\n2. **Vitest again**\nSource: [vitest.dev](https://vitest.dev/guide/)',
      counter
    );
    expect(second).toContain('[3] **Other**');
    expect(second).toContain('[1] **Vitest again**');
  });

  it('stays readable by parseWebSearchResults, with the number attached', () => {
    const hits = parseWebSearchResults(labelSearchResults(RESULT, new TurnSourceCounter()));
    expect(hits.map(hit => [hit.n, hit.title])).toEqual([
      [1, 'Vitest docs'],
      [2, 'Watch mode'],
    ]);
  });
});

describe('numberTurnSources', () => {
  it('reads the numbers main wrote into searches and fetches, in order', () => {
    const counter = new TurnSourceCounter();
    const search = labelSearchResults(RESULT, counter);
    const sources = numberTurnSources([
      { name: 'web_search', status: 'done', preview: search },
      {
        name: 'web_fetch',
        status: 'done',
        preview: 'Source [3]: https://www.example.com/a\nEverything between...',
      },
      { name: 'web_search', status: 'error', preview: search },
    ]);
    expect(sources.map(source => [source.n, source.host])).toEqual([
      [1, 'vitest.dev'],
      [2, 'example.org'],
      [3, 'example.com'],
    ]);
  });

  it('resolves nothing for results from before numbering', () => {
    expect(numberTurnSources([{ name: 'web_search', status: 'done', preview: RESULT }])).toEqual([]);
  });
});
