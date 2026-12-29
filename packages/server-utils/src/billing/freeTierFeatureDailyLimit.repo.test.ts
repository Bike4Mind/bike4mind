import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();

/** Where each feature's daily limit is checked. A new door to a limited feature is added here. */
const CHECKED: Record<string, string[]> = {
  'apps/client/pages/api/ai/llm.ts': ['chat'],
  'apps/client/pages/api/ai/music.ts': ['music'],
  'apps/client/pages/api/ai/test-realtime-voice.ts': ['tts'],
  'apps/client/pages/api/blog/generate-featured-image.ts': ['image'],
  'apps/client/pages/api/data-lakes/rlm-answer.ts': ['chat'],
  'apps/client/pages/api/fabfiles/[id]/edit.ts': ['chat'],
  'apps/client/pages/api/help/chat.ts': ['chat'],
  'apps/client/pages/api/image-jobs/index.ts': ['image'],
  'apps/client/pages/api/lattice/chat.ts': ['chat'],
  'apps/client/pages/api/transforms/batch.ts': ['chat'],
  'apps/client/pages/api/v1/image-edits.ts': ['image'],
  'apps/client/pages/api/v1/image-generations.ts': ['image'],
  'apps/client/pages/api/v1/voice/sessions/index.ts': ['chat'],
  'apps/client/server/agents/authoring/generateAgentAvatar.ts': ['image', 'image'],
  'apps/client/server/chatCompletion/external/embedRoute.ts': ['chat'],
  'apps/client/server/chatCompletion/external/sseRoute.ts': ['chat'],
  'apps/client/server/chatCompletion/turns/sessionTurnCore.ts': ['chat'],
  'apps/client/server/queueHandlers/questProcessor.ts': ['chat'],
  'apps/client/server/utils/startAgentExecution.ts': ['chat'],
  'packages/server-utils/src/billing/meterPlatformCompletion.ts': ['chat'],
  'packages/server-utils/src/generationJobs/audioJobWiring.ts': ['soundEffects', 'tts'],
  'packages/server-utils/src/generationJobs/wiring.ts': ['image', 'music', 'video'],
};

describe('free-tier daily limit call sites', () => {
  it('are the expected ones, each with its feature', () => {
    const files = execFileSync(
      'git',
      [
        'grep',
        '--untracked',
        '-lE',
        'freeTierFeature:|checkFreeTierFeatureDailyLimit\\(|dailySpendCapFor\\(',
        '--',
        'apps/**/*.ts',
        'packages/**/*.ts',
        ':!**/*.test.ts',
      ],
      { cwd: root, encoding: 'utf8' }
    )
      .trim()
      .split('\n');

    const checked: Record<string, string[]> = {};
    for (const file of files) {
      const source = readFileSync(join(root, file), 'utf8');
      const named = [
        ...source.matchAll(/freeTierFeature: [^\n]*'(\w+)'/g),
        ...source.matchAll(/checkFreeTierFeatureDailyLimit\(\{[^}]*?feature: '(\w+)'/g),
        ...source.matchAll(/dailySpendCapFor\('(\w+)'/g),
      ].map(match => match[1]);
      if (named.length > 0) checked[file] = named.toSorted();
    }
    expect(checked).toEqual(CHECKED);
  });

  it('move a turn to the cheap lane from the chat turn doors alone', () => {
    const switching = execFileSync(
      'git',
      [
        'grep',
        '--untracked',
        '-lE',
        '(pickCheapLaneSwitchModel|offerCheapLaneSwitch)\\(',
        '--',
        'apps/**/*.ts',
        'packages/**/*.ts',
        ':!**/*.test.ts',
      ],
      { cwd: root, encoding: 'utf8' }
    )
      .trim()
      .split('\n')
      .filter(file => file !== 'packages/server-utils/src/billing/cheapLane.ts');
    expect(switching).toEqual([
      'apps/client/server/chatCompletion/external/sseRoute.ts',
      'apps/client/server/chatCompletion/turns/sessionTurnCore.ts',
    ]);
    for (const file of switching) expect(CHECKED[file]).toEqual(['chat']);
  });
});
