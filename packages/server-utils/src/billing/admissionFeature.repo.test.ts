import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();

/** Calls that name no feature on purpose, by file, with how many. */
const WITHOUT_FEATURE: Record<string, number> = {
  // The definition, and the two wrappers whose callers name the feature.
  'b4m-core/services/src/llm/modelAdmission.ts': 1,
  'packages/server-utils/src/billing/modelAdmission.ts': 1,
  'packages/server-utils/src/billing/assertMediaModelAdmission.ts': 3,
  // Tools name the feature on each check.
  'b4m-core/services/src/llm/tools/helpers/modelAdmission.ts': 1,
  // The organization policy check only; the free-tier gate runs on the second admission there.
  'b4m-core/services/src/llm/ChatCompletionInvoke.ts': 1,
  // Lists models rather than admitting a call.
  'apps/client/server/utils/callerModelList.ts': 1,
};

/** The argument list of every `createModelAdmission(` in the source, to its balanced closing parenthesis. */
function admissionCalls(source: string): string[] {
  return [...source.matchAll(/\bcreate(?:Shared)?ModelAdmission\(/g)].map(match => {
    const start = match.index + match[0].length;
    let depth = 1;
    let end = start;
    while (depth > 0 && end < source.length) {
      if (source[end] === '(') depth++;
      if (source[end] === ')') depth--;
      end++;
    }
    return source.slice(start, end - 1);
  });
}

const isSystemModel = (args: string) => /,\s*true\s*$/.test(args);
const namesCall = (args: string) => /\bfeature:/.test(args) && /\bviaApiKey:/.test(args);

describe('free-tier feature of model admissions', () => {
  it('is named, with the API key signal, wherever a user-chosen model is admitted', () => {
    const files = execFileSync(
      'git',
      [
        'grep',
        '--untracked',
        '-lE',
        'create(Shared)?ModelAdmission\\(',
        '--',
        'apps/**/*.ts',
        'packages/**/*.ts',
        'b4m-core/**/*.ts',
        ':!**/*.test.ts',
      ],
      { cwd: root, encoding: 'utf8' }
    )
      .trim()
      .split('\n');

    const unnamed: Record<string, number> = {};
    for (const file of files) {
      const calls = admissionCalls(readFileSync(join(root, file), 'utf8'));
      const count = calls.filter(args => !isSystemModel(args) && !namesCall(args)).length;
      if (count > 0) unnamed[file] = count;
    }
    expect(unnamed).toEqual(WITHOUT_FEATURE);
  });
});
