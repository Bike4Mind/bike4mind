import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { FILE_PATH_PROPERTY, rehypeFilePaths } from './filePaths';
import { ReplyMarkdown } from './ReplyMarkdown';
import { splitOpenMath } from './streamingMarkdown';

// Emotion's <style> tags carry the CSS rules (which name katex and data-file-path); assert on the markup only.
const render = (text: string, streaming = false) =>
  renderToStaticMarkup(<ReplyMarkdown text={text} streaming={streaming} />).replace(/<style[\s\S]*?<\/style>/g, '');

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
    expect(html).toContain('katex-error');
    expect(html).toContain('\\notacommand{');
  });

  it("shows invalid TeX in the danger colour with KaTeX's message as the tooltip", () => {
    const html = render('The limit is $$\\frac{1}{x$$ as x grows.');
    const error = html.match(/<span class="katex-error"[^>]*>/)?.[0] ?? '';
    expect(error).toMatch(/title="[^"]*KaTeX parse error[^"]*"/);
    expect(error).toContain('color:var(--joy-palette-danger-plainColor)');
  });

  it('does not turn path-like inline math into a file link', () => {
    const code = (className: string[]) => ({
      type: 'element',
      tagName: 'code',
      properties: { className },
      children: [{ type: 'text', value: 'src/index.ts' }],
    });
    const paragraph = { type: 'element', tagName: 'p', children: [code(['language-math']), code([])] };
    rehypeFilePaths()({ type: 'root', children: [paragraph] });
    const [math, plain] = paragraph.children as { tagName: string; properties?: Record<string, unknown> }[];
    expect(math?.tagName).toBe('code');
    expect(plain?.properties?.[FILE_PATH_PROPERTY]).toBe('src/index.ts');
  });

  it('keeps trust off: no link or custom class from TeX', () => {
    const link = render('$$\\href{javascript:alert(1)}{x}$$');
    expect(link).not.toMatch(/<a\b/);
    expect(link).not.toContain('href=');
    const cls = render('$$\\htmlClass{evil}{x}$$');
    expect(cls).not.toMatch(/class="[^"]*\bevil\b/);
  });

  it('shows an unclosed display block as plain source while streaming', () => {
    const html = render('Intro\n\n$$\nx = \\frac{1', true);
    expect(html).toContain('chat-markdown-open-math');
    expect(html).not.toContain('katex');
  });

  it('does not split a finished message at a stray $$', () => {
    const html = render('Intro\n\n$$\nx = 1\n\nmore prose');
    expect(html).not.toContain('chat-markdown-open-math');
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

  it('does not treat a backtick fence with a backtick in its info string as a fence', () => {
    expect(splitOpenMath('```a`b\n$$\nx')).toEqual({ head: '```a`b\n', tail: '$$\nx' });
  });

  it('splits at an unclosed opener inside a blockquote', () => {
    expect(splitOpenMath('> a\n> $$\n> x')).toEqual({ head: '> a\n', tail: '> $$\n> x' });
    expect(splitOpenMath('> $$\n> x\n> $$')).toEqual({ head: '> $$\n> x\n> $$', tail: '' });
  });

  it('treats a quoted fence line inside an unquoted code block as code', () => {
    const text = '```\n> ```\n$$\nx\n```';
    expect(splitOpenMath(text)).toEqual({ head: text, tail: '' });
  });

  it('ends a quoted fence or math block when its blockquote ends', () => {
    expect(splitOpenMath('> $$\n> x\n\nafter')).toEqual({ head: '> $$\n> x\n\nafter', tail: '' });
    expect(splitOpenMath('> ```\n> code\nafter\n$$\nx')).toEqual({ head: '> ```\n> code\nafter\n', tail: '$$\nx' });
  });

  it('does not open a fence inside a math block', () => {
    const text = '$$\n```\n$$\nafter';
    expect(splitOpenMath(text)).toEqual({ head: text, tail: '' });
  });
});
