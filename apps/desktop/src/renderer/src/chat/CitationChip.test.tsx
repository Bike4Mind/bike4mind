import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { TurnSource } from '@shared/webSearch';
import { TurnSourcesContext } from './CitationChip';
import { ReplySources, citedSources, withSourcesBlock } from './ReplySources';
import { ReplyMarkdown } from './markdown/ReplyMarkdown';

const SOURCES: TurnSource[] = [
  { n: 1, title: 'Vitest docs', url: 'https://vitest.dev/guide/', host: 'vitest.dev' },
  { n: 2, title: 'Watch mode', url: 'https://example.org/watch', host: 'example.org' },
  { n: 3, title: 'Unused', url: 'https://unused.example/', host: 'unused.example' },
];

const render = (text: string, sources: readonly TurnSource[] = SOURCES) =>
  renderToStaticMarkup(
    <TurnSourcesContext.Provider value={sources}>
      <ReplyMarkdown text={text} />
    </TurnSourcesContext.Provider>
  );

describe('citation chips in a reply', () => {
  it('draws a chip per resolved number, splitting a list', () => {
    const html = render('Vitest is fast [1][2]. Also [1, 2].');
    expect(html.match(/data-testid="reply-citation-chip"/g)).toHaveLength(4);
    expect(html).toContain('aria-label="[1] Vitest docs"');
    expect(html).toContain('href="https://example.org/watch"');
  });

  it('leaves an unresolved marker as plain text', () => {
    const html = render('See [9] and item[7].');
    expect(html).not.toContain('reply-citation-chip');
    expect(html).toContain('[9]');
  });

  it('resolves nothing outside a turn', () => {
    expect(render('Claim [1].', [])).not.toContain('reply-citation-chip');
  });

  it('does not touch markers in code or link text', () => {
    const html = render('`a[1]` and [1](https://x.example/) here\n\n```\nb[2]\n```');
    expect(html).not.toContain('reply-citation-chip');
  });
});

describe('the sources list', () => {
  it('lists only cited sources, in number order, ignoring code', () => {
    expect(citedSources('A [2] then [1] and `[3]`', SOURCES).map(source => source.n)).toEqual([1, 2]);
    expect(citedSources('nothing', SOURCES)).toEqual([]);
  });

  it('skips link labels and reference definitions, as the chips do', () => {
    expect(citedSources('[1](https://a.example) and\n\n[2]: https://b.example', SOURCES)).toEqual([]);
  });

  it('draws a heading and one row per source', () => {
    const html = renderToStaticMarkup(<ReplySources sources={SOURCES.slice(0, 2)} />);
    expect(html).toContain('Sources');
    expect(html.match(/data-testid="reply-source-link"/g)).toHaveLength(2);
    expect(renderToStaticMarkup(<ReplySources sources={[]} />)).toBe('');
  });

  it('appends a Sources block to copied text only when something is cited', () => {
    expect(withSourcesBlock('Fast [1].', SOURCES)).toBe(
      'Fast [1].\n\nSources:\n[1] Vitest docs - https://vitest.dev/guide/'
    );
    expect(withSourcesBlock('Plain.', SOURCES)).toBe('Plain.');
  });
});
