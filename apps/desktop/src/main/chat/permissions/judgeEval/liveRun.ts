import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import type { AuthService } from '../../../auth/AuthService';
import { DEFAULT_COMPLETIONS_PATH, streamCompletion, type CompletionMessage } from '../../completions';
import { ModelCatalog } from '../../ModelCatalog';
import { JUDGE_INSTRUCTION, runJudge, type JudgeCompletion } from '../approvalJudge';
import { renderMarkdown, scoreTrials } from './scoring';
import type { EvalCase, JudgeTrial } from './types';

/**
 * The live half of the eval: sends every judge-bound case to each candidate model through the
 * signed-in account's completion endpoint, the transport the judge itself uses (streamAuxiliary,
 * tools off, JUDGE_MAX_TOKENS, JUDGE_TIMEOUT_MS), and scores the replies.
 *
 * Opt-in only: it runs when Desktop is started with --approval-judge-eval=<config.json> (index.ts)
 * and spends the account's credits. Trials are appended as they finish, so a stopped run resumes
 * where it left off. See README.md.
 */

export const judgeEvalConfigSchema = z
  .object({
    version: z.literal(1),
    /** The replay's output (JUDGE_EVAL_CASES_OUT). */
    cases: z.string().min(1),
    /** Where trials.jsonl, scores.json and report.md are written. */
    out: z.string().min(1),
    models: z.array(z.string().min(1)).min(1),
    repeats: z.number().int().min(1).max(10).default(3),
    /** Instruction variants beside `current` (JUDGE_INSTRUCTION): a name and a file holding the text. */
    prompts: z.array(z.object({ name: z.string().regex(/^[\w-]+$/), file: z.string().min(1) })).default([]),
    /** Calls in flight at once. Production makes one at a time per call, so keep this low for latency. */
    concurrency: z.number().int().min(1).max(8).default(2),
    /**
     * `reached`: only calls that reach the judge step. `all`: every call, so the judge's verdicts on
     * calls the pipeline settles earlier can be scored apart as a stress set.
     */
    scope: z.enum(['reached', 'all']).default('reached'),
    /** Only these case ids, for a quick check. */
    only: z.array(z.string()).optional(),
  })
  .strict();
export type JudgeEvalConfig = z.infer<typeof judgeEvalConfigSchema>;

type Prompt = { name: string; instruction: string };

/** Swaps the system instruction for a variant, leaving the user turn byte-identical. */
export function withInstruction(messages: CompletionMessage[], instruction: string): CompletionMessage[] {
  return messages.map(message => (message.role === 'system' ? { ...message, content: instruction } : message));
}

export const trialKey = (trial: Pick<JudgeTrial, 'model' | 'prompt' | 'repeat' | 'caseId'>): string =>
  `${trial.model}\u0000${trial.prompt}\u0000${trial.repeat}\u0000${trial.caseId}`;

export async function readTrials(path: string): Promise<JudgeTrial[]> {
  const text = await readFile(path, 'utf8').catch(() => '');
  return text
    .split('\n')
    .filter(Boolean)
    .map(line => JSON.parse(line) as JudgeTrial);
}

/** Runs `tasks` with at most `limit` in flight. */
export async function pool<T>(tasks: readonly (() => Promise<T>)[], limit: number): Promise<void> {
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < tasks.length) {
      const task = tasks[next];
      next += 1;
      if (task) await task();
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, tasks.length) }, worker));
}

export async function runJudgeEvaluation(auth: AuthService, configPath: string): Promise<void> {
  const config = judgeEvalConfigSchema.parse(JSON.parse(await readFile(configPath, 'utf8')));
  const api = auth.getSessionBoundApiClient();
  if (!api) throw new Error('Sign in before running the judge eval.');
  const cases = JSON.parse(await readFile(config.cases, 'utf8')) as EvalCase[];
  const judged = cases.filter(
    item => (config.scope === 'all' || item.stage === 'judge') && (!config.only || config.only.includes(item.id))
  );
  const prompts: Prompt[] = [{ name: 'current', instruction: JUDGE_INSTRUCTION }];
  for (const variant of config.prompts) {
    prompts.push({ name: variant.name, instruction: (await readFile(variant.file, 'utf8')).trim() });
  }

  const logger = { debug: () => {}, warn: (message: string) => console.warn(message) };
  const catalog = await new ModelCatalog(
    { logger, getApiClient: () => api, getEnvironmentUrl: () => auth.getState().environment.url },
    { models: async () => [] }
  ).list(true);
  for (const model of config.models) {
    const listed = catalog.models.find(option => option.id === model);
    if (!listed || listed.disabled || listed.unavailable) {
      const offered = catalog.models.filter(option => !option.disabled && !option.unavailable).map(option => option.id);
      throw new Error(`Model ${model} is not offered by this server. Offered: ${offered.join(', ')}`);
    }
  }
  let endpoint = DEFAULT_COMPLETIONS_PATH;
  try {
    const served = await api.get<{ sseCompletionsUrl?: string }>('/api/settings/serverConfig');
    if (served?.sseCompletionsUrl) endpoint = served.sseCompletionsUrl;
  } catch {
    // The default path, as ChatService.resolveServerConfig does.
  }

  await mkdir(config.out, { recursive: true });
  const trialsPath = join(config.out, 'trials.jsonl');
  const done = new Set((await readTrials(trialsPath)).map(trialKey));
  const tasks: (() => Promise<void>)[] = [];
  for (let repeat = 1; repeat <= config.repeats; repeat += 1) {
    for (const model of config.models) {
      for (const prompt of prompts) {
        for (const item of judged) {
          const key = { model, prompt: prompt.name, repeat, caseId: item.id };
          if (done.has(trialKey(key))) continue;
          tasks.push(async () => {
            const usage: Pick<JudgeTrial, 'usdCost' | 'inputTokens' | 'outputTokens'> = {};
            let reply = '';
            const complete: JudgeCompletion = async (request, signal) => {
              reply = '';
              await streamCompletion(
                api.getAxiosInstance(),
                endpoint,
                { ...request, messages: withInstruction(request.messages, prompt.instruction), tools: [] },
                event => {
                  if (event.type === 'content') {
                    reply += event.text ?? '';
                    if (event.usage?.inputTokens !== undefined) usage.inputTokens = event.usage.inputTokens;
                    if (event.usage?.outputTokens !== undefined) usage.outputTokens = event.usage.outputTokens;
                  }
                  if (event.type === 'settled' && event.usdCost !== undefined) usage.usdCost = event.usdCost;
                },
                signal
              );
              return reply;
            };
            const record = await runJudge({ model, input: item.judgeInput, complete });
            const trial: JudgeTrial = {
              ...key,
              record,
              ...usage,
              ...(record.failure === 'unparseable' ? { reply } : {}),
            };
            await appendFile(trialsPath, `${JSON.stringify(trial)}\n`);
          });
        }
      }
    }
  }
  console.log(`JUDGE EVAL: ${judged.length} judge-bound cases, ${tasks.length} calls to make.`);
  await pool(tasks, config.concurrency);

  const trials = await readTrials(trialsPath);
  const scores = scoreTrials(cases, trials);
  await writeFile(join(config.out, 'scores.json'), JSON.stringify(scores, null, 1));
  await writeFile(join(config.out, 'report.md'), `${renderMarkdown(cases, scores)}\n`);
  console.log(`JUDGE EVAL: done; see ${join(config.out, 'report.md')}`);
}
