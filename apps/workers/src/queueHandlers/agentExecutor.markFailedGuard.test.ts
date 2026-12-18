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
    const sites = [...source.matchAll(/markFailedIfActive\(/g)];
    // Floor so a scanner that stops matching fails loudly instead of passing on nothing.
    expect(sites.length).toBeGreaterThanOrEqual(3);
    const unwrapped = sites
      .filter(m => !/markFailedWithRetry\(\s*\(\) => agentExecutionRepository\.$/.test(source.slice(0, m.index)))
      .map(m => source.slice(m.index, m.index + 80));
    expect(unwrapped).toEqual([]);
  });

  it('passes the Lambda context to every failExecution call', () => {
    const callStart = /failExecution\(\s*logger\s*,/g;
    const withoutContext: string[] = [];
    let found = 0;
    let match: RegExpExecArray | null;
    while ((match = callStart.exec(source)) !== null) {
      found++;
      let depth = 0;
      let end = match.index + 'failExecution'.length;
      do {
        if (source[end] === '(') depth++;
        if (source[end] === ')') depth--;
        end++;
      } while (depth > 0);
      const call = source.slice(match.index, end);
      if (!/,\s*context,?\s*\)$/.test(call)) withoutContext.push(call);
      callStart.lastIndex = end;
    }
    // Floor so a scanner that stops matching fails loudly instead of passing on nothing.
    expect(found).toBeGreaterThan(30);
    expect(withoutContext).toEqual([]);
  });

  it('reflects on a failed loop run only while the failure write after it still fits in the Lambda', () => {
    const start = source.indexOf("logger.error('[Error] Agent execution failed'");
    const reflect = source.indexOf('await reflectLoopRun(', start);
    const gate = source.slice(start, reflect);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(gate).toMatch(
      /if \(loopId && context\.getRemainingTimeInMillis\(\) > LOOP_REFLECT_TIMEOUT_MS \+ MARK_FAILED_MIN_REMAINING_MS\)/
    );
  });

  it('skips the parent failure notifications in the DAG hook when the write was declined', () => {
    const start = source.indexOf('DAG completion hook failed');
    const gate = source.indexOf('if (!parentMarkedFailed)', start);
    const notify = source.indexOf("reason: 'dag_hook_error'", start);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(gate).toBeGreaterThan(start);
    expect(gate).toBeLessThan(notify);
  });
});
