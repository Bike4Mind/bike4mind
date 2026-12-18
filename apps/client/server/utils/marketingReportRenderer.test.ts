import { describe, it, expect } from 'vitest';
import { renderMarkdown, sanitizeReportHtml, renderAndSanitize } from './marketingReportRenderer';

describe('renderMarkdown', () => {
  it('converts markdown headings to HTML', () => {
    expect(renderMarkdown('## Hello')).toContain('<h2>Hello</h2>');
  });

  it('converts markdown lists', () => {
    const result = renderMarkdown('- item one\n- item two');
    expect(result).toContain('<li>item one</li>');
  });
});

describe('sanitizeReportHtml', () => {
  it('strips script tags', () => {
    const result = sanitizeReportHtml('<script>alert(1)</script><p>safe</p>');
    expect(result).not.toContain('<script>');
    expect(result).toContain('<p>safe</p>');
  });

  it('handles deeply nested discarded iframe fallback without overflowing the stack', () => {
    const result = sanitizeReportHtml('<iframe>'.repeat(20_000) + 'safe');

    expect(result).toContain('safe');
    expect(result).not.toMatch(/<\/?iframe\b/i);
  });

  it('sanitizes markup inside discarded iframe fallback', () => {
    const result = sanitizeReportHtml(
      '<iframe><p onclick="alert(1)">safe</p><script>alert(1)</script><a href="javascript:alert(1)">link</a>'
    );

    expect(result).toBe('<p>safe</p><a>link</a>');
  });

  it('strips onclick attributes', () => {
    const result = sanitizeReportHtml('<p onclick="alert(1)">text</p>');
    expect(result).not.toContain('onclick');
    expect(result).toContain('<p>text</p>');
  });

  it('strips javascript: href', () => {
    const result = sanitizeReportHtml('<a href="javascript:alert(1)">click</a>');
    expect(result).not.toContain('javascript:');
  });

  it('strips data: image src (only remotely hosted images allowed)', () => {
    const result = sanitizeReportHtml('<img src="data:image/png;base64,abc123" alt="x">');
    expect(result).not.toContain('data:');
  });

  it('preserves allowed tags and attributes', () => {
    const result = sanitizeReportHtml('<p class="intro"><strong>Bold</strong></p>');
    expect(result).toContain('<p class="intro">');
    expect(result).toContain('<strong>Bold</strong>');
  });

  it("keeps img tags with an https src (what's-new emails embed images)", () => {
    const result = sanitizeReportHtml('<img src="https://example.com/img.png" alt="test">');
    expect(result).toContain('<img');
    expect(result).toContain('https://example.com/img.png');
    expect(result).toContain('alt="test"');
  });

  it('strips a javascript: img src while keeping the tag', () => {
    const result = sanitizeReportHtml('<img src="javascript:alert(1)" alt="x">');
    expect(result).not.toContain('javascript:');
  });

  it('strips style attribute', () => {
    const result = sanitizeReportHtml('<p style="color:red">text</p>');
    expect(result).not.toContain('style=');
  });

  it('strips id attribute', () => {
    const result = sanitizeReportHtml('<p id="my-id">text</p>');
    expect(result).not.toContain('id=');
  });
});

describe('sanitizeReportHtml with allowDataImages', () => {
  const opts = { allowDataImages: true };
  const svg = 'data:image/svg+xml;charset=utf-8,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22%3E%3C/svg%3E';
  const png = 'data:image/png;base64,iVBORw0KGgo=';

  it('keeps a data: SVG image', () => {
    const result = sanitizeReportHtml(`<img src="${svg}" alt="chart">`, opts);
    expect(result).toContain(`src="${svg}"`);
    expect(result).toContain('alt="chart"');
  });

  it('keeps data: PNG, JPEG, GIF and WebP images', () => {
    for (const type of ['png', 'jpeg', 'gif', 'webp']) {
      const src = `data:image/${type};base64,AAAA`;
      expect(sanitizeReportHtml(`<img src="${src}">`, opts)).toContain(`src="${src}"`);
    }
    expect(sanitizeReportHtml(`<img src="${png}">`, opts)).toContain(png);
  });

  it('drops the src of a data: URL that is not an image type, keeping the tag', () => {
    for (const src of ['data:text/html,<script>alert(1)</script>', 'data:application/xhtml+xml,x', 'data:,plain']) {
      const result = sanitizeReportHtml(`<img src="${src}" alt="x">`, opts);
      expect(result).toContain('<img');
      expect(result).not.toContain('src=');
    }
  });

  it('checks the type the way a browser reads the URL, ignoring whitespace and case', () => {
    expect(sanitizeReportHtml('<img src=" DATA:text/html,x">', opts)).not.toContain('src=');
    expect(sanitizeReportHtml('<img src="da\nta:text/html,x">', opts)).not.toContain('src=');
    expect(sanitizeReportHtml('<img src="DATA:IMAGE/PNG;base64,AAAA">', opts)).toContain('src=');
  });

  it('still refuses data: links and javascript: images', () => {
    const result = sanitizeReportHtml(`<a href="${svg}">x</a><img src="javascript:alert(1)">`, opts);
    expect(result).not.toContain('data:');
    expect(result).not.toContain('javascript:');
  });

  it('still keeps https images', () => {
    expect(sanitizeReportHtml('<img src="https://example.com/a.png">', opts)).toContain('https://example.com/a.png');
  });

  it("is off by default, for the what's-new emails", () => {
    expect(sanitizeReportHtml(`<img src="${svg}">`)).not.toContain('data:');
    expect(renderAndSanitize(`<img src="${png}">`)).not.toContain('data:');
  });
});

describe('renderAndSanitize', () => {
  it('passes allowDataImages through to the sanitizer', () => {
    const md = '<figure class="chart"><img src="data:image/png;base64,AAAA" alt="Spend by week"></figure>';
    expect(renderAndSanitize(md, { allowDataImages: true })).toContain('src="data:image/png;base64,AAAA"');
    expect(renderAndSanitize(md)).not.toContain('data:');
  });

  it('is byte-identical to manual render+sanitize pipeline', () => {
    const md = '## XSS Test\n\n<script>alert(1)</script>\n\nSafe **content**.';
    const manual = sanitizeReportHtml(renderMarkdown(md));
    const combined = renderAndSanitize(md);
    expect(combined).toBe(manual);
  });

  it('strips XSS payloads in markdown', () => {
    const md = '[click me](javascript:alert(1))';
    const result = renderAndSanitize(md);
    expect(result).not.toContain('javascript:');
  });

  it('keeps a markdown-embedded image', () => {
    const result = renderAndSanitize('![logo](https://example.com/logo.png)');
    expect(result).toContain('<img');
    expect(result).toContain('https://example.com/logo.png');
  });
});
