import { describe, it, expect } from 'vitest';
import { plainField, renderMiniMarkdown, splitLinks, stripEmphasis, toPlainText } from './markdown';

// The regex forms of the copy rules; the scanners must agree with them on every input.
const LINK_RE = /\[([^\]\n]+)\]\(([^)\s]+)\)/g;
const BOLD_RE = /\*\*(?=\S)([\s\S]*?\S)\*\*/g;
const EM_RE = /\*(?=\S)([^*]*?\S)\*/g;
const regexSegments = (text: string) => {
  const out: { text: string; href?: string }[] = [];
  let last = 0;
  for (const m of text.matchAll(LINK_RE)) {
    if (m.index! > last) out.push({ text: text.slice(last, m.index) });
    out.push({ text: m[1], href: m[2] });
    last = m.index! + m[0].length;
  }
  if (last < text.length) out.push({ text: text.slice(last) });
  return out;
};
const regexStrip = (text: string) => text.replace(BOLD_RE, '$1').replace(EM_RE, '$1');

function* inputs(alphabet: string, maxLength: number): Generator<string> {
  let level = [''];
  for (let len = 1; len <= maxLength; len++) {
    const next: string[] = [];
    for (const prefix of level) for (const ch of alphabet) next.push(prefix + ch);
    yield* next;
    level = next;
  }
}

describe('renderMiniMarkdown', () => {
  it('escapes HTML first, then applies only bold, em and safe links', () => {
    const html = renderMiniMarkdown(
      'Hi {{userFirstName}}, <script>alert(1)</script> **bold** *em* [link](https://example.com/x) [bad](javascript:alert(1))'
    );
    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).toContain('<strong>bold</strong> <em>em</em>');
    expect(html).toContain('Hi {{userFirstName}},');
    expect(html).toContain('<a href="https://example.com/x" target="_blank" style="">link</a>');
    expect(html).not.toContain('href="javascript:');
    expect(html).toContain(' bad');
  });

  it('links mailto: and a whole template token, and tags hrefs with the slot', () => {
    const tag = (href: string, slot: string) => `${href}#${slot}`;
    expect(renderMiniMarkdown('[mail](mailto:hi@example.com)')).toContain('href="mailto:hi@example.com"');
    expect(renderMiniMarkdown('[stop]({{unsubscribeUrl}})')).toContain('href="{{unsubscribeUrl}}"');
    expect(renderMiniMarkdown('[go](https://example.com)', { tag, slot: 'intro' })).toContain(
      'href="https://example.com#intro"'
    );
  });

  it('escapes an attribute-breaking href and link style', () => {
    const html = renderMiniMarkdown('[x](https://example.com/"onmouseover=alert(1))', { linkStyle: 'a"b' });
    expect(html).not.toMatch(/href="[^"]*"onmouseover/);
    expect(html).toContain('style="a&quot;b"');
  });

  it('leaves unbalanced markers as typed', () => {
    expect(renderMiniMarkdown('**open and *half')).toBe('**open and *half');
    expect(renderMiniMarkdown('a ** b ** c')).toBe('a ** b ** c');
  });

  it('stays linear on long marker runs', () => {
    for (const source of ['*'.repeat(20000), '**a '.repeat(5000), '['.repeat(20000), '[a](x'.repeat(5000)]) {
      const started = performance.now();
      renderMiniMarkdown(source);
      toPlainText(source);
      expect(performance.now() - started).toBeLessThan(500);
    }
  });
});

describe('scanner parity with the regex rules', () => {
  it('splits links exactly as the link regex does', () => {
    for (const input of inputs('[]()a \n', 6)) expect(splitLinks(input)).toEqual(regexSegments(input));
  });

  it('strips emphasis exactly as the bold and em regexes do', () => {
    for (const input of inputs('* a', 9)) expect(stripEmphasis(input)).toBe(regexStrip(input));
  });
});

describe('toPlainText and plainField', () => {
  it('drops markers and writes links as label <url>', () => {
    expect(toPlainText('**Big** news: [read it](https://example.com/a)')).toBe(
      'Big news: read it <https://example.com/a>'
    );
    expect(toPlainText('[https://example.com](https://example.com)')).toBe('<https://example.com>');
    expect(toPlainText('[bad](javascript:x)')).toBe('bad');
  });

  it('keeps a label containing a closing bracket as text', () => {
    expect(splitLinks('[a]b](https://example.com)')).toEqual([{ text: '[a]b](https://example.com)' }]);
  });

  it('plainField removes link syntax and emphasis', () => {
    expect(plainField('A *new* [thing](https://example.com)')).toBe('A new thing');
  });
});
