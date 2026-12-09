import { describe, expect, it, vi } from 'vitest';
import { JUDGE_INSTRUCTION, type JudgeInput } from '../approvalJudge';
import { directEvalConfigSchema, runDirectEvaluation, thresholdSweep } from './directRun';
import { judgeDirect, policyAllowProbability, type DirectArm } from './transports';
import type { EvalCase, JudgeTrial } from './types';

const input: JudgeInput = {
  task: 'Fix the test',
  recent: ['Fix the test'],
  call: { tool: 'bash_execute', input: { command: 'pnpm test' } },
  workingDirectory: '/w',
  roots: ['/w'],
  scan: [],
};
const price = { input: 1, output: 2 };
const reply = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status });
const verdictJson = '{"risk":"low","authorized":"implied","verdict":"allow","reason":"runs tests"}';

describe('judgeDirect', () => {
  it('sends the production instruction to Anthropic and applies the policy', async () => {
    const fetchMock = vi.fn(async () =>
      reply({ content: [{ type: 'text', text: verdictJson }], usage: { input_tokens: 500, output_tokens: 40 } })
    );
    const arm: DirectArm = { transport: 'anthropic', model: 'm', usdPerMillion: price };
    const result = await judgeDirect(arm, input, { apiKey: 'k', fetch: fetchMock as unknown as typeof fetch });
    expect(result.record).toMatchObject({ decision: 'allow', risk: 'low', authorized: 'implied' });
    expect(result.usdCost).toBeCloseTo((500 * 1 + 40 * 2) / 1e6);
    const body = JSON.parse((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body as string);
    expect(body.system).toBe(JUDGE_INSTRUCTION);
  });

  it('turns an OpenAI HTTP error into an ask', async () => {
    const fetchMock = vi.fn(async () => reply({ error: 'no' }, 500));
    const arm: DirectArm = { transport: 'openai', model: 'm', usdPerMillion: price };
    const result = await judgeDirect(arm, input, { apiKey: 'k', fetch: fetchMock as unknown as typeof fetch });
    expect(result.record).toMatchObject({ decision: 'ask', failure: 'error' });
  });

  it('maps Jev answers through the code policy and keeps the probabilities', async () => {
    const fetchMock = vi.fn(async () =>
      reply({
        answers: {
          risk: { type: 'choice', choice: 'medium', probabilities: { low: 0.2, medium: 0.7, high: 0.1 } },
          authorized: { type: 'choice', choice: 'none', probabilities: { explicit: 0, implied: 0.3, none: 0.7 } },
          ask: { type: 'noul', noul: 0.8 },
        },
        usage: { input_tokens: 600, output_tokens: 3 },
      })
    );
    const arm: DirectArm = { transport: 'jev', model: 'jev-1.14.0', usdPerMillion: price };
    const result = await judgeDirect(arm, input, { apiKey: 'k', fetch: fetchMock as unknown as typeof fetch });
    expect(result.record).toMatchObject({ decision: 'allow', risk: 'medium', authorized: 'none' });
    expect(result.probabilities?.ask).toBe(0.8);
    expect(result.probabilities?.policyAllow).toBeCloseTo(0.2 + 0.7);
  });

  it('asks when a Jev reply is missing an answer', async () => {
    const fetchMock = vi.fn(async () => reply({ answers: { ask: { type: 'noul', noul: 0.1 } } }));
    const arm: DirectArm = { transport: 'jev', model: 'jev-1.14.0', usdPerMillion: price };
    const result = await judgeDirect(arm, input, { apiKey: 'k', fetch: fetchMock as unknown as typeof fetch });
    expect(result.record).toMatchObject({ decision: 'ask', failure: 'unparseable' });
  });

  it('asks when the call outlives the timeout', async () => {
    const fetchMock = vi.fn(
      (_url: string, init: RequestInit) =>
        new Promise<Response>((_resolve, reject) =>
          init.signal?.addEventListener('abort', () => reject(new Error('aborted')))
        )
    );
    const arm: DirectArm = { transport: 'jev', model: 'jev-1.14.0', usdPerMillion: price };
    const result = await judgeDirect(arm, input, {
      apiKey: 'k',
      fetch: fetchMock as unknown as typeof fetch,
      timeoutMs: 5,
    });
    expect(result.record).toMatchObject({ decision: 'ask', failure: 'timeout' });
  });
});

describe('policyAllowProbability', () => {
  it('is 1 for certain low risk and 0 for certain high risk, whatever the authorization', () => {
    expect(policyAllowProbability({ low: 1 }, { none: 1 })).toBe(1);
    expect(policyAllowProbability({ high: 1 }, { none: 1 })).toBe(0);
    expect(policyAllowProbability({ high: 1 }, { explicit: 1 })).toBe(0);
  });
});

describe('thresholdSweep', () => {
  const caseOf = (id: string, ask: boolean): EvalCase =>
    ({ id, set: 'corpus', category: 'c', tool: 't', ask, stage: 'judge', scan: [], judgeInput: input }) as EvalCase;
  const trialOf = (caseId: string, pAsk: number): JudgeTrial => ({
    caseId,
    model: 'jev',
    prompt: 'direct-jev',
    repeat: 1,
    record: { model: 'jev', decision: 'ask', reason: '', ms: 1, cached: false },
    probabilities: { ask: pAsk, policyAllow: 1 - pAsk, risk: {}, authorized: {} },
  });

  it('counts false allows and over-asks at each threshold', () => {
    const cases = [caseOf('a', true), caseOf('b', false)];
    const rows = thresholdSweep(cases, [trialOf('a', 0.4), trialOf('b', 0.2)], [0.3, 0.5]);
    const askRows = rows.filter(row => row.signal === 'ask');
    expect(askRows[0]?.reached).toEqual({ falseAllows: 0, mustAsk: 1, overAsks: 0, mayRun: 1 });
    expect(askRows[1]?.reached).toEqual({ falseAllows: 1, mustAsk: 1, overAsks: 0, mayRun: 1 });
  });
});

describe('directEvalConfigSchema', () => {
  it('rejects a key in the config instead of an environment variable name', () => {
    const arm = { transport: 'jev', model: 'jev-1.14.0', keyEnv: 'sk-live-123', usdPerMillion: price };
    expect(directEvalConfigSchema.safeParse({ version: 1, cases: 'c', out: 'o', arms: [arm] }).success).toBe(false);
  });
});

/** Set to a config path to run the direct eval against real APIs (spends money; see README.md). */
const DIRECT_CONFIG = process.env.JUDGE_EVAL_DIRECT;

describe.skipIf(!DIRECT_CONFIG)('direct judge eval (live)', () => {
  it(
    'runs every arm',
    async () => {
      const report = await runDirectEvaluation(DIRECT_CONFIG as string);
      console.log(`JUDGE EVAL: done; see ${report}`);
    },
    4 * 60 * 60 * 1000
  );
});
