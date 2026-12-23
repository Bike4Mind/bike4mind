import { describe, expect, it } from 'vitest';
import { markdownToText } from './markdownToText';

describe('markdownToText', () => {
  it('drops the markup and keeps the words and structure', async () => {
    const text = await markdownToText(
      '# Title\n\nsome **bold** and `code` with [a link](https://x.test)\n\n- one\n- two\n\n1. a\n2. b\n'
    );
    expect(text).toBe('Title\n\nsome bold and code with a link (https://x.test)\n\n- one\n- two\n\n1. a\n2. b\n');
  });

  it('keeps code verbatim, prefixes quotes and indents nested lists', async () => {
    const text = await markdownToText('```\n  indented\n```\n\n> quoted\n\n- a\n  - b\n\n---\n');
    expect(text).toContain('  indented');
    expect(text).toContain('> quoted');
    expect(text).toContain('- a\n  - b');
    expect(text).toContain('---');
  });

  it('writes a table as rows of cells and a task list with its boxes', async () => {
    const text = await markdownToText('| a | b |\n| - | - |\n| 1 | 2 |\n\n- [x] done\n- [ ] todo\n');
    expect(text).toContain('a | b\n1 | 2');
    expect(text).toContain('- [x] done\n- [ ] todo');
  });

  it('does not repeat a link whose text is its address', async () => {
    expect(await markdownToText('<https://x.test>')).toBe('https://x.test\n');
  });

  it('keeps a single newline in prose as a line break', async () => {
    expect(await markdownToText('Line 1\nLine 2\nLine 3')).toBe('Line 1\nLine 2\nLine 3\n');
  });
});
