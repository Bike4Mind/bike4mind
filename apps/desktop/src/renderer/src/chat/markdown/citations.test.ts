import { describe, expect, it } from 'vitest';
import { CITATION_PROPERTY, rehypeCitations } from './citations';

interface Node {
  type: string;
  tagName?: string;
  value?: string;
  properties?: Record<string, unknown>;
  children?: Node[];
}

function paragraph(text: string): Node {
  const p: Node = { type: 'element', tagName: 'p', children: [{ type: 'text', value: text }] };
  rehypeCitations()({ type: 'root', children: [p] });
  return p;
}

const texts = (p: Node) => (p.children ?? []).filter(child => child.type === 'text').map(child => child.value);

describe('rehypeCitations', () => {
  it('joins a chip to the word before it with a non-breaking space', () => {
    const p = paragraph('Vitest is fast [1] and light [2][3].');
    expect(texts(p)).toEqual(['Vitest is fast\u00a0', ' and light\u00a0', '.']);
    expect(p.children?.filter(child => child.properties?.[CITATION_PROPERTY]).length).toBe(3);
  });

  it('swaps a soft line break before a marker the same way', () => {
    expect(texts(paragraph('Vitest is fast\n[1]'))).toEqual(['Vitest is fast\u00a0']);
  });

  it('leaves the text after a chip and a marker-free text untouched', () => {
    expect(texts(paragraph('Fast [1] then more words'))).toEqual(['Fast\u00a0', ' then more words']);
    expect(texts(paragraph('No markers here '))).toEqual(['No markers here ']);
  });
});
