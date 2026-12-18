/**
 * @vitest-environment node
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';

import {
  LAMBDA_ENVIRONMENT_LIMIT_BYTES,
  LAMBDA_ENVIRONMENT_WARN_BYTES,
  checkLambdaEnvironmentSize,
  lambdaEnvironmentBytes,
  withoutEmptyValues,
} from '../lambdaEnvironmentSize';

const sized = (bytes: number) => {
  // {"K":"<value>"} costs 8 bytes around the value.
  const variables = { K: 'v'.repeat(bytes - 8) };
  expect(lambdaEnvironmentBytes(variables)).toBe(bytes);
  return variables;
};

describe('lambdaEnvironmentBytes', () => {
  it('measures the variables as AWS does, as a JSON object', () => {
    expect(lambdaEnvironmentBytes({})).toBe(2);
    expect(lambdaEnvironmentBytes({ A: 'b', CC: '' })).toBe('{"A":"b","CC":""}'.length);
    // Embedded quotes are escaped, which a JSON-valued variable pays for.
    expect(lambdaEnvironmentBytes({ J: '["x"]' })).toBe('{"J":"[\\"x\\"]"}'.length);
  });
});

describe('withoutEmptyValues', () => {
  it('drops only the empty strings', () => {
    expect(withoutEmptyValues({ A: '', B: 'false', C: ' ', D: '0' })).toEqual({ B: 'false', C: ' ', D: '0' });
  });
});

describe('checkLambdaEnvironmentSize', () => {
  it('passes up to the warning line', () => {
    expect(checkLambdaEnvironmentSize('fn', sized(LAMBDA_ENVIRONMENT_WARN_BYTES))).toEqual({
      status: 'ok',
      bytes: LAMBDA_ENVIRONMENT_WARN_BYTES,
    });
  });

  it('warns between the warning line and the limit, naming the largest variables', () => {
    const verdict = checkLambdaEnvironmentSize('fn', { ...sized(LAMBDA_ENVIRONMENT_LIMIT_BYTES - 20), S: 's' });
    expect(verdict.status).toBe('near-limit');
    expect(verdict).toMatchObject({
      message: expect.stringMatching(/^fn environment is \d+ of 4096 bytes .*Largest: K \(/),
    });
  });

  it('fails past the limit', () => {
    expect(checkLambdaEnvironmentSize('fn', sized(LAMBDA_ENVIRONMENT_LIMIT_BYTES + 1)).status).toBe('over-limit');
  });
});

describe('frontend server wiring', () => {
  const web = readFileSync(join(__dirname, '..', 'web.ts'), 'utf8');

  it('drops empty values from the Lambda environment only, not from the build', () => {
    expect(web).toContain('args.environment = $output(args.environment ?? {}).apply(withoutEmptyValues);');
  });

  it('sizes the Lambda input environment, ahead of the AWS call', () => {
    expect(web).toContain("checkLambdaEnvironmentSize('frontend server', environment.variables ?? {})");
    expect(web).toContain('fnArgs.environment = $output(fnArgs.environment ?? {}).apply(');
    expect(web).not.toMatch(/fn\.environment\.apply/);
  });

  it('keeps the JSON lists in linked resources, not the environment', () => {
    expect(web).not.toMatch(/PREVIEW_SLEEP_TARGETS|STATUS_ECS_SERVICES|statusOpsSignalsForWeb\.environment/);
    expect(web).toContain('previewSleepTargetsLink,');
    expect(web).toContain('statusEcsServicesLink,');
  });
});
