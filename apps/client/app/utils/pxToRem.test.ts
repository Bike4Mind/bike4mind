import { afterEach, describe, expect, it } from 'vitest';
import { compile, middleware, prefixer, serialize, stringify } from 'stylis';
import { pxToRem, pxToRemPlugin, realPx, scaledPx } from './pxToRem';

const build = (css: string) => serialize(compile(css), middleware([pxToRemPlugin, prefixer, stringify]));

describe('pxToRem', () => {
  it.each([
    ['font-size', '14px', '0.875rem'],
    ['margin', '-8px 0 1.5px', '-0.5rem 0 0.09375rem'],
    ['width', 'calc(100vw - 32px)', 'calc(100vw - 2rem)'],
    ['--row-height', '32px', '2rem'],
    ['border-radius', '8px', '0.5rem'],
    ['border-spacing', '8px', '0.5rem'],
    ['font', '500 14px "Font 16px", serif', '500 0.875rem "Font 16px", serif'],
    ['width', '64px', '4rem'],
    ['min-width', '400px', 'min(25rem, max(400px, 100vw))'],
    ['max-width', '400px', '25rem'],
  ])('converts %s: %s', (property, value, expected) => {
    expect(pxToRem(property, value)).toBe(expected);
  });

  it.each([
    ['border', '2px solid red'],
    ['border-bottom-width', '2px'],
    ['outline-offset', '2px'],
    ['box-shadow', '0 4px 12px black'],
    ['--joy-shadow-md', '0 4px 8px black'],
    ['--joy-focus-thickness', '2px'],
    ['height', '1px'],
    ['background', 'url("icon-16px.svg")'],
    ['color', 'var(--size-16px)'],
  ])('leaves %s: %s alone', (property, value) => {
    expect(pxToRem(property, value)).toBe(value);
  });

  it('leaves a measured length alone', () => {
    expect(pxToRem('top', realPx(120))).toBe('120PX');
  });
});

describe('pxToRemPlugin', () => {
  it('converts declarations, nested and in keyframes, but not breakpoints', () => {
    expect(build('.a{padding:16px;@media (max-width: 600px){padding:8px;}}')).toBe(
      '.a{padding:1rem;}@media (max-width: 600px){.a{padding:0.5rem;}}'
    );
    expect(build('@keyframes k{from{top:16px;}}')).toContain('top:1rem');
  });

  it('keeps vendor prefixes, on the converted value', () => {
    const css = build('.a{user-select:none;max-width:fit-content;flex-basis:16px;}');
    expect(css).toContain('-webkit-user-select:none');
    expect(css).toContain('flex-basis:1rem');
    expect(css).not.toContain('16px');
  });
});

describe('scaledPx', () => {
  afterEach(() => document.documentElement.removeAttribute('style'));

  it('follows the root font size', () => {
    expect(scaledPx(100)).toBe(100);
    document.documentElement.style.fontSize = '24px';
    expect(scaledPx(100)).toBe(150);
  });
});
