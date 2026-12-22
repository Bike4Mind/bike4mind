import { describe, expect, it } from 'vitest';
import { emailImageInsertWidth, emailImageTag, escapeHtmlAttr } from './emailImageTag';

describe('emailImageInsertWidth', () => {
  it.each([
    [300, 300],
    [600, 600],
    [1199, 600],
    [1200, 600],
    [1000, 600],
    [2400, 600],
  ])('%i -> %i', (natural, expected) => expect(emailImageInsertWidth(natural)).toBe(expected));
});

describe('emailImageTag', () => {
  it('escapes the alt text and adds the display width', () => {
    expect(emailImageTag('https://cdn.example.com/a.png', { alt: 'Say "hi" <b>&</b>', width: 400 })).toBe(
      '<img src="https://cdn.example.com/a.png" alt="Say &quot;hi&quot; &lt;b&gt;&amp;&lt;/b&gt;" width="400" style="display:block;max-width:100%;height:auto;border:0;" />'
    );
  });

  it('omits the width when it is unknown', () => {
    expect(emailImageTag('https://cdn.example.com/a.png')).toBe(
      '<img src="https://cdn.example.com/a.png" alt="" style="display:block;max-width:100%;height:auto;border:0;" />'
    );
  });

  it('escapes every attribute-breaking character', () => {
    expect(escapeHtmlAttr('a"b<c>d&e')).toBe('a&quot;b&lt;c&gt;d&amp;e');
  });
});
