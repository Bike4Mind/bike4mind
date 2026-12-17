import { describe, expect, it } from 'vitest';
import { markdownToHtml } from './markdownToHtml';

describe('markdownToHtml', () => {
  it('writes one self-contained light page with the title', async () => {
    const html = await markdownToHtml('# Hi\n\ntext', 'A <b> & "c"');
    expect(html.startsWith('<!DOCTYPE html>')).toBe(true);
    expect(html).toContain('<title>A &lt;b&gt; &amp; &quot;c&quot;</title>');
    expect(html).toContain('<meta name="color-scheme" content="light">');
    expect(html).toContain('<h1>Hi</h1>');
    expect(html).not.toMatch(/<(script|link)\b/);
    expect(html).not.toContain('src=');
  });

  it('shows raw HTML in the source as text instead of running it', async () => {
    const html = await markdownToHtml('<script>alert(1)</script>\n\nhi <img src=x onerror=alert(1)>', 't');
    expect(html).not.toContain('<script>alert');
    expect(html).not.toContain('<img');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
  });

  it('keeps web and mail links and drops any other scheme', async () => {
    const html = await markdownToHtml('[a](https://x.test?q="1") [b](javascript:alert(1)) [c](data:text/html,x)', 't');
    expect(html).toContain('<a href="https://x.test?q=&quot;1&quot;">a</a>');
    expect(html).not.toContain('javascript:');
    expect(html).not.toContain('data:text');
    expect(html).toContain('b');
  });

  it('renders lists, code, quotes, tables and rules', async () => {
    const html = await markdownToHtml(
      '3. c\n4. d\n\n- [x] done\n\n```\n<x>\n```\n\n> q\n\n| a |\n| - |\n| 1 |\n\n---\n\n~~s~~ `i`',
      't'
    );
    expect(html).toContain('<ol start="3">');
    expect(html).toContain('<li>[x] ');
    expect(html).toContain('<pre><code>&lt;x&gt;</code></pre>');
    expect(html).toContain('<blockquote>');
    expect(html).toContain('<th>a</th>');
    expect(html).toContain('<td>1</td>');
    expect(html).toContain('<hr>');
    expect(html).toContain('<del>s</del> <code>i</code>');
  });

  it('keeps a list that starts at 0 and inlines tight items', async () => {
    const tight = await markdownToHtml('0. a\n1. b\n', 't');
    expect(tight).toContain('<ol start="0"><li>a</li><li>b</li></ol>');
    const loose = await markdownToHtml('- a\n\n- b\n', 't');
    expect(loose).toContain('<li><p>a</p></li>');
  });

  it('turns a single newline in prose into a line break, as the chat shows it', async () => {
    const html = await markdownToHtml('Line 1\nLine 2\nLine 3', 't');
    expect(html).toContain('Line 1<br>');
    expect(html).toContain('Line 2<br>');
    expect(html).toContain('Line 3');
  });
});
