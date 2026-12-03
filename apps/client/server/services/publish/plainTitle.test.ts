import { describe, it, expect } from 'vitest';
import {
  deriveReplyTitle,
  displayReplyTitle,
  displayReplyTitleFromBasis,
  REPLY_TITLE_MAX,
  replyTitleBasis,
  stripInlineMarkdown,
} from './plainTitle';

describe('stripInlineMarkdown', () => {
  it.each([
    ['Session 1 Recap: *Tides of the Drowned Crown*', 'Session 1 Recap: Tides of the Drowned Crown'],
    ['**Bold** and _italic_ and ~~gone~~', 'Bold and italic and gone'],
    ['Use `npm ci` here', 'Use npm ci here'],
    ['See [the docs](https://example.com/docs)', 'See the docs'],
    ['***Both***', 'Both'],
    ['Why `a*b*c` matters', 'Why a*b*c matters'],
    ['Run `*glob*` and *this*', 'Run *glob* and this'],
    ['See [docs](https://example.com/a_(b)) now', 'See docs now'],
    ['![diagram](https://example.com/x.png) overview', 'diagram overview'],
  ])('%j -> %j', (input, expected) => {
    expect(stripInlineMarkdown(input)).toBe(expected);
  });

  it.each(['snake_case_name stays', '5 * 3 = 15', 'Price: 2 * 4 * 6'])('leaves %j alone', input => {
    expect(stripInlineMarkdown(input)).toBe(input);
  });
});

describe('displayReplyTitle', () => {
  it('strips a title cut from the first line before the write path stripped markers', () => {
    expect(displayReplyTitle('Recap: *Tides*', '# Recap: *Tides*\n\nbody')).toBe('Recap: Tides');
  });

  it('keeps a caller-supplied title verbatim', () => {
    expect(displayReplyTitle('*Draft* v2', 'Some reply body')).toBe('*Draft* v2');
  });

  it('keeps an embedded artifact name verbatim', () => {
    const body = '<artifact identifier="a" type="text/html" title="my_tool_v2"><p>x</p></artifact>';
    expect(displayReplyTitle('my_tool_v2', body)).toBe('my_tool_v2');
  });

  it('gives the same result from a precomputed basis as from the body', () => {
    const body = '# Recap: *Tides*\n\nbody';
    expect(displayReplyTitleFromBasis('Recap: *Tides*', replyTitleBasis(body))).toBe(
      displayReplyTitle('Recap: *Tides*', body)
    );
    expect(displayReplyTitleFromBasis('*Draft* v2', replyTitleBasis(''))).toBe('*Draft* v2');
  });

  it('re-derives a title an older derivation cut from a code fence or table row', () => {
    expect(displayReplyTitle('```bash', '```bash\necho hi\n```')).toBe('echo hi');
    expect(displayReplyTitle('| name | value |', '| name | value |\n|---|---|\n| a | 1 |\n\nThe values.')).toBe(
      'The values.'
    );
  });

  it('re-derives a title cut from a table header without outer pipes', () => {
    expect(displayReplyTitle('name | value', 'name | value\n--- | ---\na | 1\n\nThe values.')).toBe('The values.');
  });

  it('keeps a prose title that merely contains a pipe', () => {
    expect(displayReplyTitle('Pick A | B', 'Pick A | B\n\nmore')).toBe('Pick A | B');
  });

  it('keeps a caller-supplied title verbatim even when the reply opens with a table', () => {
    expect(displayReplyTitle('| My | Title |', '| name | value |\n|---|---|\n| a | 1 |')).toBe('| My | Title |');
  });
});

describe('deriveReplyTitle', () => {
  it('cuts a long first line at a word boundary with an ellipsis', () => {
    const line = 'Here is a long answer about everyday conversation habits '.repeat(5).trim();
    const title = deriveReplyTitle(line);
    expect(title.length).toBeLessThanOrEqual(120);
    expect(title.endsWith('...')).toBe(true);
    expect(line.startsWith(title.slice(0, -3))).toBe(true);
    expect(line.charAt(title.length - 3)).toBe(' ');
  });

  it('uses the first prose line, stripped of markdown heading markers', () => {
    expect(deriveReplyTitle('# Hello world\n\nmore text')).toBe('Hello world');
  });

  it('drops inline markdown markers so the page title reads as plain text', () => {
    expect(deriveReplyTitle('## Session 1 Recap: *Tides of the Drowned Crown*\n\nbody')).toBe(
      'Session 1 Recap: Tides of the Drowned Crown'
    );
    expect(deriveReplyTitle('**Weekly summary**\n\nbody')).toBe('Weekly summary');
  });

  it('prefers prose over a leading artifact block', () => {
    expect(deriveReplyTitle('Intro line\n<artifact type="text/html" title="Tip">y</artifact>')).toBe('Intro line');
  });

  it('falls back to the artifact title when the reply is nothing but an artifact', () => {
    expect(deriveReplyTitle('<artifact type="text/html" title="Tip Calculator">...</artifact>')).toBe('Tip Calculator');
  });

  it('falls back to "Shared reply" when there is no prose and no usable artifact title', () => {
    // No title attribute -> parser assigns "Untitled Artifact", which is skipped.
    expect(deriveReplyTitle('<artifact type="text/html">y</artifact>')).toBe('Shared reply');
    expect(deriveReplyTitle('---\n\n```\n```')).toBe('Shared reply');
  });

  it('never returns the raw <artifact> wrapper tag as the title (#708)', () => {
    const title = deriveReplyTitle('<artifact type="text/html" title="Real Title"><label>x</label></artifact>');
    expect(title).not.toContain('<artifact');
    expect(title).toBe('Real Title');
  });

  it('skips a leading code block for the prose after it', () => {
    expect(deriveReplyTitle('```bash\necho hi\n```\n\nThis prints a greeting.')).toBe('This prints a greeting.');
  });

  it('skips a leading table, including one without outer pipes, for the prose after it', () => {
    expect(deriveReplyTitle('| name | value |\n| :--- | ---: |\n| a | 1 |\n\nTwo rows.')).toBe('Two rows.');
    expect(deriveReplyTitle('name | value\n--- | ---\na | 1\nSummary line')).toBe('Summary line');
  });

  it('keeps a pipe-led prose line that is not followed by a delimiter row', () => {
    expect(deriveReplyTitle('|x| is the absolute value of x.')).toBe('|x| is the absolute value of x.');
  });

  it('bounds the work for a very long table header cell', () => {
    const input = `| ${'['.repeat(80000)} | b |\n|---|---|\n| 1 | 2 |`;
    const started = performance.now();
    const title = deriveReplyTitle(input);
    expect(performance.now() - started).toBeLessThan(500);
    expect(title.length).toBeLessThanOrEqual(REPLY_TITLE_MAX + 3);
  });

  it('does not take a heading inside a code block as prose', () => {
    expect(deriveReplyTitle('```bash\n# comment\necho hi\n```\nAfter')).toBe('After');
    expect(deriveReplyTitle('~~~~\n```\n~~~\nstill code\n~~~~\nAfter')).toBe('After');
  });

  it('titles a code-only reply by its first code line', () => {
    expect(deriveReplyTitle('```bash\necho hi\n```')).toBe('echo hi');
  });

  it('titles a reply of only tables and code by the first table header', () => {
    expect(deriveReplyTitle('| **name** | value |\n|---|---|\n| a | 1 |\n\n```python\nprint(1)\n```')).toBe(
      'name, value'
    );
  });

  it('prefers an embedded artifact name over table or code content', () => {
    expect(deriveReplyTitle('```bash\necho hi\n```\n<artifact type="text/html" title="Tip">y</artifact>')).toBe('Tip');
  });
});
