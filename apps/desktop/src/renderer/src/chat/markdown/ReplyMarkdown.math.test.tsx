import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ReplyMarkdown } from './ReplyMarkdown';
import { splitOpenMath } from './streamingMarkdown';

// Emotion's <style> tags carry the CSS rules (which name katex and data-file-path); assert on the markup only.
const render = (text: string) =>
  renderToStaticMarkup(<ReplyMarkdown text={text} />).replace(/<style[\s\S]*?<\/style>/g, '');

describe('ReplyMarkdown math', () => {
  it('renders a display block with KaTeX', () => {
    const html = render('Roots:\n\n$$\nx = \\frac{-b}{2a}\n$$\n\nDone.');
    expect(html).toContain('katex-display');
    expect(html).toContain('katex-html');
    expect(html).toContain('class="mfrac"');
  });

  it('renders promoted single-dollar and paren math inline', () => {
    const html = render('Energy $E = mc^2$ and \\(a^2 + b^2\\).');
    expect(html).toContain('class="katex"');
    expect(html).not.toContain('katex-display');
  });

  it('leaves currency and shell variables as text', () => {
    const html = render('It costs $5 to $10, see $HOME.');
    expect(html).not.toContain('katex');
    expect(html).toContain('$5 to $10');
  });

  it('keeps invalid TeX as source instead of throwing', () => {
    const html = render('Bad $$\\notacommand{$$ here');
    expect(html).toContain('katex');
  });

  it('does not turn a path-like formula into a file link', () => {
    const html = render('$$\nsrc/index.ts\n$$');
    expect(html).not.toContain('data-file-path');
  });

  it('shows an unclosed display block as plain source', () => {
    const html = render('Intro\n\n$$\nx = \\frac{1');
    expect(html).toContain('chat-markdown-open-math');
    expect(html).not.toContain('katex');
  });
});

describe('splitOpenMath', () => {
  it('passes closed math through', () => {
    expect(splitOpenMath('a\n$$\nx\n$$\nb')).toEqual({ head: 'a\n$$\nx\n$$\nb', tail: '' });
  });

  it('splits at an unclosed opener', () => {
    expect(splitOpenMath('a\n$$\nx')).toEqual({ head: 'a\n', tail: '$$\nx' });
  });

  it('ignores $$ inside a fence', () => {
    const text = '```\n$$\n```\nafter';
    expect(splitOpenMath(text)).toEqual({ head: text, tail: '' });
  });
});
