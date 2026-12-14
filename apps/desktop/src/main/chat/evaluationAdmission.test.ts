import { AxiosError, AxiosHeaders } from 'axios';
import { describe, expect, it } from 'vitest';
import {
  EvaluationBudgetExhaustedError,
  evaluationAdmissionRefusal,
  evaluationAdmissionRefusalOf,
  evaluationBudgetExhaustion,
  liveEvaluationExit,
} from './evaluationAdmission';

describe('evaluationAdmissionRefusal', () => {
  it('names the user allowlist for a 403 evaluation_not_enabled', () => {
    expect(evaluationAdmissionRefusal(403, { errorCode: 'evaluation_not_enabled' })?.message).toContain(
      'Admin > Settings > AI Configuration > Controlled Evaluation: Allowed User IDs'
    );
  });

  it('names the model allowlist for the evaluationModelIds 400', () => {
    expect(
      evaluationAdmissionRefusal(400, {
        message: 'Evaluation model is not enabled in the evaluationModelIds admin setting.',
      })?.message
    ).toContain('Controlled Evaluation: Allowed Model IDs');
  });

  it('leaves any other 403 or 400 alone', () => {
    expect(evaluationAdmissionRefusal(403, { errorCode: 'FEATURE_DISABLED' })).toBeNull();
    expect(evaluationAdmissionRefusal(403, undefined)).toBeNull();
    expect(evaluationAdmissionRefusal(400, { message: 'Unsupported evaluation model or output bound.' })).toBeNull();
  });

  it('reads a parsed JSON rejection body', () => {
    const error = new AxiosError('rejected', 'ERR_BAD_REQUEST', undefined, undefined, {
      status: 403,
      statusText: '',
      headers: {},
      config: { headers: new AxiosHeaders() },
      data: { error: 'Evaluation execution is not enabled for this account.', errorCode: 'evaluation_not_enabled' },
    });
    expect(evaluationAdmissionRefusalOf(error)).not.toBeNull();
    expect(evaluationAdmissionRefusalOf(new Error('plain'))).toBeNull();
  });
});

describe('liveEvaluationExit', () => {
  it('exits zero only for a complete run', () => {
    expect(liveEvaluationExit({ status: 'fulfilled', value: { status: 'complete' } }).code).toBe(0);
  });

  it('exits non-zero with the refusal reason', () => {
    const exit = liveEvaluationExit({
      status: 'fulfilled',
      value: { status: 'server-administrative-authorization-required', reason: 'Add it to the allowlist.' },
    });
    expect(exit.code).toBe(1);
    expect(exit.message).toContain('Add it to the allowlist.');
  });

  it('exits non-zero when the run threw before starting', () => {
    expect(
      liveEvaluationExit({ status: 'rejected', reason: new Error('Evaluation config file does not exist.') })
    ).toEqual({
      code: 1,
      message: expect.stringContaining('Evaluation config file does not exist.'),
    });
  });
});

describe('evaluationBudgetExhaustion', () => {
  it('recognizes only the 422 evaluation_budget_exhausted refusal', () => {
    expect(evaluationBudgetExhaustion(422, { errorCode: 'evaluation_budget_exhausted' })).toBeInstanceOf(
      EvaluationBudgetExhaustedError
    );
    expect(evaluationBudgetExhaustion(422, { errorCode: 'something_else' })).toBeNull();
    expect(evaluationBudgetExhaustion(403, { errorCode: 'evaluation_budget_exhausted' })).toBeNull();
  });
});
