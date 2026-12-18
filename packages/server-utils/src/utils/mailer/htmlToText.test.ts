import { describe, it, expect } from 'vitest';
import { htmlToText } from './htmlToText';

describe('htmlToText', () => {
  it('keeps link targets readable after their label', () => {
    expect(htmlToText('<p>Read <a href="https://example.com/news">the update</a> today.</p>')).toBe(
      'Read the update (https://example.com/news) today.'
    );
  });

  it('prints a link once when its label is the URL', () => {
    expect(htmlToText('<a href="https://example.com">https://example.com</a>')).toBe('https://example.com');
  });

  it('shows a mailto link as the address and drops fragment and javascript links', () => {
    expect(htmlToText('<a href="mailto:help@example.com">Write to us</a>')).toBe('Write to us (help@example.com)');
    expect(htmlToText('<a href="#top">Top</a> <a href="javascript:void(0)">Run</a>')).toBe('Top Run');
  });

  it('drops images, styles, scripts and the head', () => {
    const html =
      '<html><head><title>T</title><style>p{color:red}</style></head>' +
      '<body><img src="https://example.com/x.png" alt="logo"><p>Hello</p><script>alert(1)</script></body></html>';
    expect(htmlToText(html)).toBe('Hello');
  });

  it('puts blocks on their own lines and paragraphs apart, and decodes entities', () => {
    const html = '<h1>News</h1><p>One &amp; two</p><div>Line<br>break</div><ul><li>A</li><li>B</li></ul>';
    expect(htmlToText(html)).toBe('News\n\nOne & two\n\nLine\nbreak\n\n- A\n- B');
  });

  it('collapses source whitespace', () => {
    expect(htmlToText('<p>\n   Hello\n     world  </p>')).toBe('Hello world');
  });

  it('keeps table cells on one row', () => {
    expect(htmlToText('<table><tr><td>Plan</td><td>Pro</td></tr><tr><td>Seats</td><td>5</td></tr></table>')).toBe(
      'Plan Pro\nSeats 5'
    );
  });
});
