import { describe, expect, it } from 'vitest';
import { classifyFrameFailure } from './deliveryFailure';

const failure = (name: string, httpStatusCode?: number) =>
  Object.assign(new Error('failed'), { name, ...(httpStatusCode ? { $metadata: { httpStatusCode } } : {}) });

describe('classifyFrameFailure', () => {
  // The gateway's 413 names no error type, so the SDK surfaces it as `Unknown`, or as a SyntaxError
  // when the body is not JSON.
  it.each(['Unknown', 'SyntaxError', 'PayloadTooLargeException'])('labels a 413 named %s too_large', name => {
    expect(classifyFrameFailure(failure(name, 413))).toBe('too_large');
  });

  it.each([
    ['PayloadTooLargeException', undefined, 'too_large'],
    ['GoneException', 410, 'gone'],
    ['LimitExceededException', 429, 'throttled'],
    ['ForbiddenException', 403, 'forbidden'],
    ['Unknown', 500, 'other'],
    ['Error', undefined, 'other'],
  ])('labels %s with status %s as %s', (name, status, expected) => {
    expect(classifyFrameFailure(failure(name, status))).toBe(expected);
  });
});
