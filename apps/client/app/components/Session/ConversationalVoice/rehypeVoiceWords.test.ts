import { describe, expect, it } from 'vitest';
import { rehypeVoiceWords, VOICE_WORD_CLASS } from './rehypeVoiceWords';

type Node = { type: string; tagName?: string; value?: string; properties?: Record<string, unknown>; children?: Node[] };

const text = (value: string): Node => ({ type: 'text', value });
const el = (tagName: string, children: Node[], properties: Record<string, unknown> = {}): Node => ({
  type: 'element',
  tagName,
  properties,
  children,
});

function words(node: Node): string[] {
  if (node.tagName === 'span' && (node.properties?.className as string[])?.includes(VOICE_WORD_CLASS)) {
    return [node.children?.[0]?.value ?? ''];
  }
  return (node.children ?? []).flatMap(words);
}

describe('rehypeVoiceWords', () => {
  it('wraps every word in a span and keeps the spaces between them', () => {
    const tree = el('root', [el('p', [text('Paris is lovely. '), el('strong', [text('Truly')])])]);
    rehypeVoiceWords()(tree);
    expect(words(tree)).toEqual(['Paris', 'is', 'lovely.', 'Truly']);
    const p = tree.children![0];
    expect(p.children!.map(c => c.value ?? c.tagName)).toEqual(['span', ' ', 'span', ' ', 'span', ' ', 'strong']);
  });

  it('leaves code and KaTeX output alone', () => {
    const tree = el('root', [
      el('pre', [el('code', [text('const x = 1')])]),
      el('p', [el('code', [text('npm i')]), el('span', [text('x + y')], { className: ['katex'] })]),
    ]);
    rehypeVoiceWords()(tree);
    expect(words(tree)).toEqual([]);
  });
});
