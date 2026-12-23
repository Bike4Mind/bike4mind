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

/** The feature each admission names, by file, in source order. A new call site is added here with its feature. */
const FEATURES: Record<string, string[]> = {
  'apps/client/pages/api/ai/music.ts': ['music'],
  'apps/client/pages/api/ai/test-realtime-voice.ts': ['tts'],
  'apps/client/pages/api/ai/voice-sessions/index.ts': ['voiceConversation'],
  'apps/client/pages/api/blog/generate-featured-image.ts': ['image'],
  'apps/client/pages/api/data-lakes/rlm-answer.ts': ['chat'],
  'apps/client/pages/api/fabfiles/[id]/edit.ts': ['chat'],
  'apps/client/pages/api/help/chat.ts': ['chat'],
  'apps/client/pages/api/lattice/chat.ts': ['chat'],
  'apps/client/pages/api/transforms/batch.ts': ['chat'],
  'apps/client/pages/api/v1/voice/sessions/index.ts': ['voiceConversation'],
  'apps/client/pages/api/voice/realtime/sessions.ts': ['voiceConversation'],
  'apps/workers/src/queueHandlers/agentExecutor.ts': ['chat', 'chat'],
  'b4m-core/services/src/cliCompletions.ts': ['chat'],
  'b4m-core/services/src/llm/ChatCompletionInvoke.ts': ['chat'],
  'b4m-core/services/src/llm/ChatCompletionProcess.ts': ['chat'],
  'packages/server-utils/src/billing/meterPlatformCompletion.ts': ['chat', 'chat'],
  // Passes on what its callers name.
  'packages/server-utils/src/billing/modelAdmission.ts': ['opts.feature'],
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
const namedFeature = (args: string) => args.match(/\bfeature:\s*'?([\w.]+)/)?.[1];
/** A literal is no signal: the value has to come from how the call was authenticated. */
const namesCall = (args: string) =>
  namedFeature(args) !== undefined && /\bviaApiKey:\s*(?!(?:true|false|undefined)\b)\S/.test(args);

describe('free-tier feature of model admissions', () => {
  it('is the expected one, with the API key signal, wherever a user-chosen model is admitted', () => {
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
    const features: Record<string, string[]> = {};
    for (const file of files) {
      const calls = admissionCalls(readFileSync(join(root, file), 'utf8'));
      const count = calls.filter(args => !isSystemModel(args) && !namesCall(args)).length;
      if (count > 0) unnamed[file] = count;
      const named = calls.flatMap(args => namedFeature(args) ?? []);
      if (named.length > 0) features[file] = named;
    }
    expect(unnamed).toEqual(WITHOUT_FEATURE);
    expect(features).toEqual(FEATURES);
  });
});
