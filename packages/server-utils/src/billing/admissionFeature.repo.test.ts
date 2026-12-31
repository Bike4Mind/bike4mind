import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import * as common from '@bike4mind/common';
import { createModelAdmission } from '@bike4mind/services/llm/modelAdmission';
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
  'apps/client/pages/api/v1/voice/sessions/index.ts': ['voiceConversation', 'chat'],
  'apps/client/pages/api/voice/realtime/sessions.ts': ['voiceConversation'],
  'apps/client/server/dataLakes/research/assertJudgeModelAllowed.ts': ['chat'],
  'apps/client/server/utils/callerModelList.ts': ['chat'],
  'apps/workers/src/queueHandlers/agentExecutor.ts': ['chat', 'chat'],
  'b4m-core/services/src/cliCompletions.ts': ['chat'],
  'b4m-core/services/src/llm/ChatCompletionInvoke.ts': ['chat'],
  'b4m-core/services/src/llm/ChatCompletionProcess.ts': ['chat'],
  // The chat model a web turn moves to when the daily cap refuses its own.
  'packages/server-utils/src/billing/cheapLane.ts': ['chat'],
  'packages/server-utils/src/billing/meterPlatformCompletion.ts': ['chat', 'chat'],
  // Whether the plan locks the trial model, then whether every other rule admits it.
  'packages/server-utils/src/billing/modelTrial.ts': ['chat', 'chat'],
  // Passes on what its callers name.
  'packages/server-utils/src/billing/modelAdmission.ts': ['opts.feature'],
};

/** The argument list of every call the pattern matches (it ends at the opening parenthesis), to its balanced close. */
function callArguments(source: string, pattern: RegExp): string[] {
  return [...source.matchAll(pattern)].map(match => {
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

const admissionCalls = (source: string) => callArguments(source, /\bcreate(?:Shared)?ModelAdmission\(/g);

const isSystemModel = (args: string) => /,\s*true\s*$/.test(args);
const namedFeature = (args: string) => args.match(/\bfeature:\s*'?([\w.]+)/)?.[1];
/** A literal is no signal: the value has to come from how the call was authenticated. `viaApiKey` alone passes one on. */
const namesCall = (args: string) =>
  namedFeature(args) !== undefined && /\bviaApiKey(?::\s*(?!(?:true|false|undefined)\b)\S|\s*[,}])/.test(args);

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

/** Every service that takes the admission as a dependency, with the name a route starts it by. */
const SERVICE_ENTRY_POINTS: Record<string, string> = {
  'b4m-core/services/src/audioJobs/createSoundEffectJob.ts': 'createSoundEffectJob',
  'b4m-core/services/src/audioJobs/createSpeechJob.ts': 'createSpeechJob',
  'b4m-core/services/src/imageJobs/createImageJobs.ts': 'createImageJobs',
  'b4m-core/services/src/llm/ImageEdit.ts': 'getImageEdit',
  'b4m-core/services/src/llm/ImageGeneration.ts': 'getImageGeneration',
  'b4m-core/services/src/musicJobs/createMusicJob.ts': 'createMusicJob',
  'b4m-core/services/src/videoJobs/createVideoJob.ts': 'createVideoJob',
};

/** The other calls that reach an admission: chat turns, completions, avatars. */
const OTHER_ENTRY_POINTS = ['createSessionTurn', 'executeCompletion', 'generateAgentAvatar'];

const REFUSING_OPERATIONS = [
  'createCompletion',
  'createImageJob',
  'createMusicGeneration',
  'createSessionTurn',
  'createVideoGeneration',
  'createVoiceSession',
  'editImage',
  'generateAgentAvatar',
  'generateImage',
  'generateMusic',
  'generateSoundEffect',
  'sendChatMessage',
  'synthesizeSpeech',
];

const isContract = (value: unknown): value is common.EndpointContract =>
  typeof value === 'object' && value !== null && 'operationId' in value && 'responses' in value;

const grepFiles = (pattern: string, ...paths: string[]) =>
  execFileSync('git', ['grep', '--untracked', '-lE', pattern, '--', ...paths, ':!**/*.test.ts'], {
    cwd: root,
    encoding: 'utf8',
  })
    .trim()
    .split('\n');

/** The write contracts named by each client file that starts an admitted call. */
function refusingContracts(): common.EndpointContract[] {
  const entries = [...Object.values(SERVICE_ENTRY_POINTS), ...OTHER_ENTRY_POINTS].join('|');
  const startsCall = new RegExp(`\\b(?:${entries})\\(`);
  const found = new Set<common.EndpointContract>();
  for (const file of grepFiles('Contract', 'apps/client/pages/**/*.ts', 'apps/client/server/**/*.ts')) {
    const source = readFileSync(join(root, file), 'utf8');
    if (!startsCall.test(source) && !admissionCalls(source).some(args => !isSystemModel(args))) continue;
    for (const [name] of source.matchAll(/\b\w+Contract\b/g)) {
      const contract = (common as Record<string, unknown>)[name];
      if (isContract(contract) && contract.method !== 'get') found.add(contract);
    }
  }
  return [...found];
}

/** Direct calls of the media admission helpers, by file, with the feature each names with its API key signal. The usable-model lists name none. */
const MEDIA_ADMISSION_CALLS: Record<string, (string | undefined)[]> = {
  'apps/client/pages/api/v1/music-models.ts': ['music'],
  'apps/client/pages/api/v1/video-models.ts': ['video'],
  'apps/client/server/agents/authoring/generateAgentAvatar.ts': ['image'],
  'apps/client/server/utils/callerImageModels.ts': ['image'],
  'packages/server-utils/src/musicGenerations/listUsableMusicModels.ts': [undefined],
  'packages/server-utils/src/videoGenerations/listUsableVideoModels.ts': [undefined],
};

describe('API key signal of media admissions', () => {
  it('has a known feature, or none for a list, at every direct call of the media helpers', () => {
    const helpers = '(assertMediaModelAdmission|isMediaModelAdmitted|filterAdmittedMediaModels)\\(';
    const calls: Record<string, (string | undefined)[]> = {};
    for (const file of grepFiles(helpers, 'apps/**/*.ts', 'packages/**/*.ts')) {
      if (file === 'packages/server-utils/src/billing/assertMediaModelAdmission.ts') continue;
      const source = readFileSync(join(root, file), 'utf8');
      calls[file] = callArguments(source, new RegExp(`\\b${helpers}`, 'g')).map(args =>
        namesCall(args) ? namedFeature(args) : undefined
      );
    }
    expect(calls).toEqual(MEDIA_ADMISSION_CALLS);
  });

  it('reaches the job service from every route that accepts API keys', () => {
    const entries = `(${Object.values(SERVICE_ENTRY_POINTS).join('|')})\\(`;
    const files = grepFiles(entries, 'apps/client/pages/**/*.ts');
    expect(files.length).toBeGreaterThan(0);
    const unsignalled = files.filter(file => {
      const source = readFileSync(join(root, file), 'utf8');
      if (/baseApi\(\{ auth: 'jwtOnly' \}\)/.test(source)) return false;
      // getImageEdit() and getImageGeneration() take their input in the chained invoke().
      const inputs = callArguments(source, new RegExp(`\\b${entries}(?:\\)\\.invoke\\()?`, 'g'));
      return inputs.length === 0 || inputs.some(args => !/\bapiKeyId: req\.apiKeyInfo\?\.keyId\b/.test(args));
    });
    expect(unsignalled).toEqual([]);
  });

  it('comes from how the request was authenticated, never from its input', () => {
    const passesOn = [
      // The model list helpers take the signal from the routes that call them.
      'apps/client/server/utils/callerImageModels.ts',
      'apps/client/server/utils/callerModelList.ts',
      // The queue message viewer passes a flag of the same name on to its own access check.
      'apps/client/pages/api/admin/dlq/all-messages.ts',
      'apps/client/server/utils/restrictedDlqBodies.ts',
    ];
    const values = grepFiles('viaApiKey', 'apps/client/pages/**/*.ts', 'apps/client/server/**/*.ts')
      .filter(file => !passesOn.includes(file))
      .flatMap(file =>
        readFileSync(join(root, file), 'utf8')
          .split('\n')
          .filter(line => /\bviaApiKey\b/.test(line))
          .map(line => `${file}: ${line.trim()}`)
      );
    expect(values.length).toBeGreaterThan(0);
    const fromAuth =
      /viaApiKey: Boolean\((?:req\.|billingRequest\?\.)?apiKeyInfo\)|\(req\.apiKeyInfo && \{ viaApiKey: true(?:, adminRoleWithheld: adminRoleWithheldFor\(req\.apiKeyInfo\))? \}\)/;
    expect(values.filter(value => !fromAuth.test(value))).toEqual([]);
  });
});

describe('free-tier refusal in the public contracts', () => {
  it('knows every service that takes the admission as a dependency', () => {
    expect(grepFiles('await (this|deps)\\.assertModelAdmission\\(', 'b4m-core/**/*.ts', 'packages/**/*.ts')).toEqual(
      Object.keys(SERVICE_ENTRY_POINTS)
    );
  });

  it('is a body the 403 schema of every refusing route declares in full', async () => {
    const contracts = refusingContracts();
    expect(contracts.map(contract => contract.operationId).sort()).toEqual(REFUSING_OPERATIONS);

    const bodies = await Promise.all(
      [
        { viaApiKey: true, rules: { featureRules: { tts: { allowApiKey: false } } } },
        { viaApiKey: true, rules: { apiBlockedModels: ['clip'] } },
        { viaApiKey: false, rules: {} },
      ].map(async ({ viaApiKey, rules }) => {
        const error = await createModelAdmission({
          user: {},
          configs: [],
          freeTierAllowedModels: Object.assign(new Set<string>(), rules),
          call: { feature: 'tts', viaApiKey },
        })
          .assert('clip')
          .catch(e => e);
        // The envelope of buildErrorBody in apps/client/server/middlewares/errorHandler.ts.
        return { ...error.additionalInfo, error: error.message, request_id: 'req-1' };
      })
    );
    expect(bodies.map(body => [body.errorCode, body.reason])).toEqual([
      ['model_requires_subscription', 'api_key_requires_subscription'],
      ['model_requires_subscription', 'api_key_model_requires_subscription'],
      ['model_requires_subscription', undefined],
    ]);

    // Parsing strips an undeclared field, so a full match needs both `errorCode` and `reason` declared.
    const undeclared = contracts.filter(({ responses }) =>
      bodies.some(body => {
        const parsed = responses[403]?.schema?.safeParse(body);
        return !parsed?.success || !isDeepStrictEqual(parsed.data, body);
      })
    );
    expect(undeclared.map(contract => contract.operationId)).toEqual([]);
  });

  it('is named by the 403 description of every route that answers with it', () => {
    // A turn exists before its model is admitted, so createSessionTurn reports the refusal in the stream.
    const silent = refusingContracts().filter(
      ({ operationId, responses }) =>
        operationId !== 'createSessionTurn' && !responses[403]?.description.includes('model_requires_subscription')
    );
    expect(silent.map(contract => contract.operationId)).toEqual([]);
  });

  it('is not declared by the agent run start, which admits no model', () => {
    const body = { error: 'refused', errorCode: 'model_requires_subscription', request_id: 'req-1' };
    const schema = common.startAgentExecutionContract.responses[403].schema;
    expect(schema.safeParse(body).success).toBe(false);
    expect(schema.safeParse({ ...body, errorCode: 'org_tool_not_allowed' }).success).toBe(true);
  });
});
