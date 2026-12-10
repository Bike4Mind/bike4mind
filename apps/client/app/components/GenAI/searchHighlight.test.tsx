// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { render } from '@testing-library/react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import rehypeKatex from 'rehype-katex';
import { markSearchMatches, rehypeSearchHighlight, searchPattern, type MarkableNode } from './searchHighlight';

const text = (value: string): MarkableNode => ({ type: 'text', value });
const marked = (value: string, search: string) => {
  const root: MarkableNode = { type: 'root', children: [text(value)] };
  markSearchMatches(root, searchPattern(search)!);
  return root.children!.map(node => (node.tagName === 'mark' ? ['mark', node.children![0].value] : node.value));
};

describe('searchPattern', () => {
  it('is null for an empty or missing term', () => {
    expect(searchPattern('')).toBeNull();
    expect(searchPattern()).toBeNull();
  });

  it('builds a pattern for a term with accents, punctuation or an emoji', () => {
    expect(searchPattern('caf\u00e9')).toBeInstanceOf(RegExp);
    expect(searchPattern("don't")).toBeInstanceOf(RegExp);
    expect(searchPattern('a+b')).toBeInstanceOf(RegExp);
  });
});

describe('markSearchMatches', () => {
  it('marks a literal match and keeps the surrounding text', () => {
    expect(marked('find the needle here', 'needle')).toEqual(['find the ', ['mark', 'needle'], ' here']);
  });

  it('matches case-insensitively and keeps the original casing', () => {
    expect(marked('Needle needle NEEDLE', 'needle')).toEqual([
      ['mark', 'Needle'],
      ' ',
      ['mark', 'needle'],
      ' ',
      ['mark', 'NEEDLE'],
    ]);
  });

  it.each([
    ['a.b', 'a.b axb', [['mark', 'a.b'], ' axb']],
    ['a-b', 'a-b a b', [['mark', 'a-b'], ' a b']],
    ['why?', 'why? wh', [['mark', 'why?'], ' wh']],
    ['hi!', 'oh hi! hi', ['oh ', ['mark', 'hi!'], ' hi']],
    ['1,000', 'paid 1,000 or 1000', ['paid ', ['mark', '1,000'], ' or 1000']],
  ])('treats %j as literal text, not as a pattern', (search, value, expected) => {
    expect(marked(value, search)).toEqual(expected);
  });

  it.each([
    ['caf\u00e9', 'a caf\u00e9 stop', ['a ', ['mark', 'caf\u00e9'], ' stop']],
    ["don't", "I don't know", ['I ', ['mark', "don't"], ' know']],
    ['10:30', 'at 10:30 sharp', ['at ', ['mark', '10:30'], ' sharp']],
    ['zebracorn:', 'zebracorn: here', [['mark', 'zebracorn:'], ' here']],
    ['"quoted"', 'say "quoted" now', ['say ', ['mark', '"quoted"'], ' now']],
    ['a+b', 'a+b (c)', [['mark', 'a+b'], ' (c)']],
    ['(c)', 'a+b (c)', ['a+b ', ['mark', '(c)']]],
    ['\u{1F600}', 'hi \u{1F600} there', ['hi ', ['mark', '\u{1F600}'], ' there']],
    ['CAF\u00c9', 'a caf\u00e9 stop', ['a ', ['mark', 'caf\u00e9'], ' stop']],
  ])('marks %j even though it has characters outside plain ASCII words', (search, value, expected) => {
    expect(marked(value, search)).toEqual(expected);
  });

  it('cuts a term longer than the cap by code point, so an emoji is never split', () => {
    const emoji = '\u{1F600}';
    expect(marked('x ' + emoji.repeat(100) + ' y', emoji.repeat(150))).toEqual([
      'x ',
      ['mark', emoji.repeat(100)],
      ' y',
    ]);
  });

  it('does not descend into a fenced code block', () => {
    const pre: MarkableNode = {
      type: 'element',
      tagName: 'pre',
      properties: {},
      children: [{ type: 'element', tagName: 'code', properties: {}, children: [text('zebra')] }],
    };
    const root: MarkableNode = { type: 'root', children: [pre] };
    markSearchMatches(root, searchPattern('zebra')!);
    expect(pre.children![0].children).toEqual([text('zebra')]);
  });

  it('gives a mark the requested className', () => {
    const root: MarkableNode = { type: 'element', tagName: 'span', properties: {}, children: [text('zebra')] };
    markSearchMatches(root, searchPattern('zebra')!, []);
    expect(root.children![0].properties).toEqual({ className: [] });
  });
});

describe('rehypeSearchHighlight in react-markdown', () => {
  const renderMarked = (markdown: string, search?: string) =>
    render(
      <ReactMarkdown
        remarkPlugins={[remarkGfm, [remarkMath, { singleDollarTextMath: false }]]}
        rehypePlugins={[rehypeKatex, [rehypeSearchHighlight, { search }]]}
      >
        {markdown}
      </ReactMarkdown>
    ).container;

  it.each([
    ['a heading', '# zebra crossing', 'h1 mark'],
    ['a tight list item', '- zebra crossing', 'li mark'],
    ['a loose list item', '- zebra crossing\n\n- other', 'li mark'],
    ['bold text', 'a **zebra** here', 'strong mark'],
    ['italic text', 'a *zebra* here', 'em mark'],
    ['link text', 'a [zebra](https://example.com) here', 'a mark'],
    ['inline code', 'a `zebra` here', 'code mark'],
    ['a table cell', '| a |\n| --- |\n| zebra |', 'td mark'],
    ['a blockquote', '> zebra', 'blockquote mark'],
  ])('marks a match in %s', (_, markdown, selector) => {
    const container = renderMarked(markdown, 'zebra');
    expect(container.querySelector(selector)).toHaveTextContent('zebra');
  });

  it('leaves fenced code and rendered math unmarked', () => {
    const container = renderMarked('```\nzebra\n```\n\n$$\nzebra\n$$', 'zebra');
    expect(container.querySelector('mark')).toBeNull();
  });

  it('marks nothing without a search term', () => {
    expect(renderMarked('# zebra').querySelector('mark')).toBeNull();
  });
});
