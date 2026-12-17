import { isAxiosError } from 'axios';
import type { ErrorBody } from './sseResponse';

const SETTINGS_PATH = 'Admin > Settings > AI Configuration';

/**
 * The server refused to admit evaluation work for a reason no retry or new token can change:
 * the account or model is not on the admin allowlist (apps/client/server/completionRuns/evaluation.ts).
 */
export class EvaluationAdmissionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EvaluationAdmissionError';
  }
}

export function evaluationAdmissionRefusal(
  status: number | undefined,
  body: ErrorBody | undefined
): EvaluationAdmissionError | null {
  if (status === 403 && body?.errorCode === 'evaluation_not_enabled')
    return new EvaluationAdmissionError(
      `The server has not enabled evaluation for this account. An administrator must add its user ID to ${SETTINGS_PATH} > Controlled Evaluation: Allowed User IDs.`
    );
  if (status === 400 && body?.message?.includes('evaluationModelIds'))
    return new EvaluationAdmissionError(
      `The server has not enabled this model for evaluation. An administrator must add the exact model ID to ${SETTINGS_PATH} > Controlled Evaluation: Allowed Model IDs.`
    );
  return null;
}

/**
 * The server refused a completion because the run's spend, token or request cap has no room left
 * (evaluation_budget_exhausted in apps/client/server/completionRuns/evaluation.ts). Every later
 * request would be refused the same way, so the run stops instead of recording empty attempts.
 */
export class EvaluationBudgetExhaustedError extends Error {
  constructor(
    message = 'The server evaluation budget is exhausted (its spend, token or request cap has no room left).'
  ) {
    super(message);
    this.name = 'EvaluationBudgetExhaustedError';
  }
}

export function evaluationBudgetExhaustion(
  status: number | undefined,
  body: ErrorBody | undefined
): EvaluationBudgetExhaustedError | null {
  return status === 422 && body?.errorCode === 'evaluation_budget_exhausted'
    ? new EvaluationBudgetExhaustedError()
    : null;
}

/** For a JSON (not streamed) request, whose rejected body axios has already parsed. */
export function evaluationAdmissionRefusalOf(error: unknown): EvaluationAdmissionError | null {
  if (!isAxiosError(error)) return null;
  const data: unknown = error.response?.data;
  const field = (key: string) =>
    data && typeof data === 'object' && key in data && typeof (data as Record<string, unknown>)[key] === 'string'
      ? ((data as Record<string, unknown>)[key] as string)
      : undefined;
  return evaluationAdmissionRefusal(error.response?.status, {
    message: field('message') ?? field('error'),
    errorCode: field('errorCode'),
  });
}

export interface LiveEvaluationOutcome {
  status: string;
  reason?: string;
}

/** How the opted-in Electron process ends once the run settles: a run left open is a process that never exits. */
export function liveEvaluationExit(settled: PromiseSettledResult<LiveEvaluationOutcome | undefined>): {
  code: number;
  message: string;
} {
  if (settled.status === 'rejected') {
    const reason = settled.reason instanceof Error ? settled.reason.message : String(settled.reason);
    return { code: 1, message: `EVALUATION: stopped before the run: ${reason}` };
  }
  const outcome = settled.value;
  if (outcome?.status === 'complete') return { code: 0, message: 'EVALUATION: complete.' };
  return {
    code: 1,
    message: `EVALUATION: stopped (${outcome?.status ?? 'not-run'}). ${outcome?.reason ?? 'Inspect the local evaluation report.'}`,
  };
}
