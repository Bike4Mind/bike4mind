import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const source = readFileSync(resolve(__dirname, 'agentExecutor.ts'), 'utf8');

describe('agentExecutor failure writes', () => {
  it('never calls the unguarded repository markFailed directly', () => {
    // Bare calls skip the retry and the terminal-status guard, so a late write can overwrite a finished run.
    const bare = source.match(/agentExecutionRepository\s*\.markFailed\b(?!IfActive)/g) ?? [];
    const chained = source.match(/\n\s*\.markFailed\(/g) ?? [];
    expect([...bare, ...chained]).toEqual([]);
  });

  it('routes every failure write through markFailedIfActive inside markFailedWithRetry', () => {
    expect(source.match(/markFailedIfActive\(/g)?.length).toBeGreaterThanOrEqual(3);
    const helper = source.slice(source.indexOf('async function failExecution('));
    expect(helper.slice(0, 500)).toMatch(/markFailedWithRetry\(\(\) => agentExecutionRepository\.markFailedIfActive\(/);
  });

  it('passes the Lambda context to every failExecution call except the DAG hook, which has none', () => {
    const withoutContext: string[] = [];
    let from = 0;
    for (;;) {
      const start = source.indexOf('failExecution(logger, ', from);
      if (start === -1) break;
      let depth = 0;
      let end = start + 'failExecution'.length;
      do {
        if (source[end] === '(') depth++;
        if (source[end] === ')') depth--;
        end++;
      } while (depth > 0);
      const call = source.slice(start, end);
      if (!/,\s*context,?\s*\)$/.test(call)) withoutContext.push(call);
      from = end;
    }
    expect(withoutContext).toHaveLength(1);
    expect(withoutContext[0]).toContain('DAG completion hook failed');
  });
});
