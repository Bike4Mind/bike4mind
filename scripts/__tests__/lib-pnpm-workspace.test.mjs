import { describe, it, expect } from 'vitest';
import { parseOverrides, renderOverrides } from '../lib-pnpm-workspace.mjs';

const YAML = [
  'packages:',
  '  - apps/*',
  '',
  '# note',
  'overrides:',
  '  esbuild: 0.28.1',
  '  "@smithy/core": "3.35.0"',
  '  "katex@<0.18.2": "0.18.10"',
  '',
  'onlyBuiltDependencies:',
  '  - "sharp"',
  '',
].join('\n');

describe('parseOverrides', () => {
  it('reads plain and quoted keys and values', () => {
    expect(parseOverrides(YAML)).toEqual({
      esbuild: '0.28.1',
      '@smithy/core': '3.35.0',
      'katex@<0.18.2': '0.18.10',
    });
  });

  it('returns an empty map when there is no overrides block', () => {
    expect(parseOverrides('packages:\n  - apps/*\n')).toEqual({});
  });

  it('throws on an indented line it cannot read instead of stopping early', () => {
    expect(() => parseOverrides('overrides:\n  a: 1\n  b:\n    nested: x\n  c: 2\n')).toThrow(/Unparseable/);
    expect(() => parseOverrides('overrides:\n    a: 1\n')).toThrow(/Unparseable/);
  });
});

describe('renderOverrides', () => {
  it('replaces only the overrides block and keeps the rest byte-for-byte', () => {
    const next = renderOverrides(YAML, { 'a@<1.0.0': '^1.0.0', 'katex@<0.18.2': '0.18.10' });
    expect(next).toBe(
      YAML.replace(
        '  esbuild: 0.28.1\n  "@smithy/core": "3.35.0"\n  "katex@<0.18.2": "0.18.10"\n',
        '  "a@<1.0.0": "^1.0.0"\n  "katex@<0.18.2": "0.18.10"\n'
      )
    );
    expect(parseOverrides(next)).toEqual({ 'a@<1.0.0': '^1.0.0', 'katex@<0.18.2': '0.18.10' });
  });

  it('keeps the header and each entry comment, and drops the comment of a removed entry', () => {
    const text = [
      'overrides:',
      '  # header',
      '',
      '  # why esbuild',
      '  esbuild: 0.28.1',
      '  # why old',
      '  "old@<1.0.0": "^1.0.0"',
      '  # why qs',
      '  "qs@<6.16.1": "^6.16.1"',
      '',
    ].join('\n');
    const next = renderOverrides(text, { esbuild: '0.28.1', 'qs@<6.16.1': '^6.16.1', 'new@<2.0.0': '^2.0.0' });
    expect(next).toBe(
      [
        'overrides:',
        '  # header',
        '',
        '  # why esbuild',
        '  "esbuild": "0.28.1"',
        '  # why qs',
        '  "qs@<6.16.1": "^6.16.1"',
        '  "new@<2.0.0": "^2.0.0"',
        '',
      ].join('\n')
    );
  });

  it('carries a comment over to a raised floor of the same package, once', () => {
    const text = 'overrides:\n  # why qs\n  "qs@<6.16.1": "^6.16.1"\n';
    const next = renderOverrides(text, { 'qs@<6.17.0': '^6.17.0', 'qs@<5.0.0': '^4.0.0' });
    expect(next).toBe('overrides:\n  # why qs\n  "qs@<6.17.0": "^6.17.0"\n  "qs@<5.0.0": "^4.0.0"\n');
  });

  it('does not move a comment to a sibling floor while its own entry remains', () => {
    const text = 'overrides:\n  "a@<1.0.0": "^1.0.0"\n  # why a 2\n  "a@>=2.0.0 <2.5.0": "^2.5.0"\n';
    const next = renderOverrides(text, { 'a@<1.0.0': '^1.0.0', 'a@>=2.0.0 <2.5.0': '^2.5.0' });
    expect(next).toBe('overrides:\n  "a@<1.0.0": "^1.0.0"\n  # why a 2\n  "a@>=2.0.0 <2.5.0": "^2.5.0"\n');
  });

  it('keeps the comment of a second commented floor when only its key changes', () => {
    const text =
      'overrides:\n  # why zod 3\n  "zod@<4.0.0": "^4.6.7"\n  # why zod 4\n  "zod@>=4.0.0 <4.6.7": "^4.6.7"\n';
    const next = renderOverrides(text, { 'zod@<4.0.0': '^4.6.7', 'zod@>=4.0.0 <4.7.0': '^4.7.0' });
    expect(next).toBe(
      'overrides:\n  # why zod 3\n  "zod@<4.0.0": "^4.6.7"\n  # why zod 4\n  "zod@>=4.0.0 <4.7.0": "^4.7.0"\n'
    );
  });

  it('keeps a comment that follows the last entry', () => {
    const text = 'overrides:\n  "a@<1.0.0": "^1.0.0"\n  # closing note\nother:\n  - x\n';
    expect(renderOverrides(text, parseOverrides(text))).toBe(text);
  });

  it('appends a block when the file has none', () => {
    const next = renderOverrides('packages:\n  - apps/*\n', { 'a@<1.0.0': '^1.0.0' });
    expect(next).toBe('packages:\n  - apps/*\noverrides:\n  "a@<1.0.0": "^1.0.0"\n');
  });
});
