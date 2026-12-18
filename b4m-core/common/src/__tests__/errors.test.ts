import { describe, it, expect, vi } from 'vitest';
import { z } from 'zod';
import {
  formatZodError,
  HttpStatus,
  HTTPError,
  CompletionUsageRecordingError,
  isCompletionUsageRecordingError,
  InternalServerError,
  NotFoundError,
  UnprocessableEntityError,
  BadRequestError,
  UnauthorizedError,
  ForbiddenError,
  TooManyRequestsError,
  CorruptedFileError,
  isZodError,
  PermissionDeniedError,
  ChunkClaimLostError,
  isChunkClaimLostError,
  DuplicateFabFileError,
  isDuplicateFabFileError,
  UrlBlockedError,
  isUrlBlockedError,
  StorageLimitError,
  describeStorageLimitError,
  isStorageLimitError,
  parseStorageLimitErrorInfo,
  redactStorageLimitError,
  type StorageLimitErrorInfo,
} from '../errors';

describe('HttpStatus enum', () => {
  it('has correct status codes', () => {
    expect(HttpStatus.Ok).toBe(200);
    expect(HttpStatus.BadRequest).toBe(400);
    expect(HttpStatus.NotFound).toBe(404);
    expect(HttpStatus.InternalServerError).toBe(500);
    expect(HttpStatus.TooManyRequests).toBe(429);
  });
});

describe('HTTP error classes', () => {
  it('HTTPError has correct statusCode and message', () => {
    const err = new HTTPError(418, 'teapot');
    expect(err.statusCode).toBe(418);
    expect(err.message).toBe('teapot');
    expect(err.name).toBe('HTTPError');
    expect(err).toBeInstanceOf(Error);
  });

  it('HTTPError supports additionalInfo', () => {
    const err = new HTTPError(400, 'bad', { field: 'email' });
    expect(err.additionalInfo).toEqual({ field: 'email' });
  });

  const cases: Array<[string, new (msg?: string) => HTTPError, number]> = [
    ['InternalServerError', InternalServerError, 500],
    ['NotFoundError', NotFoundError, 404],
    ['UnprocessableEntityError', UnprocessableEntityError, 422],
    ['BadRequestError', BadRequestError, 400],
    ['UnauthorizedError', UnauthorizedError, 401],
    ['ForbiddenError', ForbiddenError, 403],
    ['TooManyRequestsError', TooManyRequestsError, 429],
  ];

  it.each(cases)('%s has correct statusCode %i', (name, ErrorClass, expectedCode) => {
    const err = new ErrorClass('test message');
    expect(err.statusCode).toBe(expectedCode);
    expect(err.message).toBe('test message');
    expect(err.name).toBe(name);
    expect(err).toBeInstanceOf(HTTPError);
    expect(err).toBeInstanceOf(Error);
  });

  it('CorruptedFileError builds message from filename and type', () => {
    const err = new CorruptedFileError('photo.jpg', 'image/jpeg', 'header missing');
    expect(err.statusCode).toBe(HttpStatus.UnprocessableEntity);
    expect(err.message).toContain('photo.jpg');
    expect(err.message).toContain('image/jpeg');
    expect(err.message).toContain('header missing');
    expect(err.name).toBe('CorruptedFileError');
  });

  it('CorruptedFileError works without corruptionDetails', () => {
    const err = new CorruptedFileError('file.pdf', 'application/pdf');
    expect(err.message).toContain('file.pdf');
    expect(err.message).not.toContain(':');
  });
});

describe('HTTPError across copies of this package', () => {
  // vi.resetModules gives a second module instance, as a process that loads both the CJS and ESM build has.
  const loadSecondCopy = async () => {
    vi.resetModules();
    const other = await import('../errors');
    expect(other.HTTPError).not.toBe(HTTPError);
    return other;
  };

  it('matches an HTTPError subclass thrown by the other copy', async () => {
    const other = await loadSecondCopy();
    expect(new other.NotFoundError('Session not found')).toBeInstanceOf(HTTPError);
    expect(new NotFoundError('Session not found')).toBeInstanceOf(other.HTTPError);
  });

  it('keeps the plain prototype test for subclasses', async () => {
    const other = await loadSecondCopy();
    expect(new other.NotFoundError() instanceof NotFoundError).toBe(false);
    expect(new NotFoundError() instanceof BadRequestError).toBe(false);
    expect(new NotFoundError()).toBeInstanceOf(NotFoundError);
  });

  it('does not match errors that are not HTTPErrors', () => {
    expect(Object.assign(new Error('x'), { statusCode: 404 }) instanceof HTTPError).toBe(false);
    expect((null as unknown) instanceof HTTPError).toBe(false);
    expect(('HTTPError' as unknown) instanceof HTTPError).toBe(false);
  });
});

describe('isZodError', () => {
  it('returns false for non-zod errors', () => {
    expect(isZodError(new Error('nope'))).toBe(false);
    expect(isZodError(null)).toBe(false);
    expect(isZodError(undefined)).toBe(false);
    expect(isZodError('string')).toBe(false);
  });

  it('returns true for objects with name ZodError', () => {
    const fakeZod = { name: 'ZodError' };
    expect(isZodError(fakeZod)).toBe(true);
  });
});

describe('formatZodError', () => {
  const schema = z.object({ model: z.string(), messages: z.array(z.object({ role: z.string() })).min(1) });
  const failure = (input: unknown, type: z.ZodType = schema) => {
    const parsed = type.safeParse(input);
    if (parsed.success) throw new Error('expected a parse failure');
    return parsed.error;
  };

  it('joins issues on one line with the prefix and quoted dot paths', () => {
    expect(formatZodError(failure({ model: 1, messages: [{ role: 2 }] }))).toBe(
      'Validation error: Invalid input: expected string, received number at "model"; ' +
        'Invalid input: expected string, received number at "messages[0].role"'
    );
  });

  it('lists at most maxIssues issues', () => {
    expect(formatZodError(failure({}), { maxIssues: 1 })).toBe(
      'Validation error: Invalid input: expected string, received undefined at "model"'
    );
  });

  it('names a root array index and omits the path for a root issue', () => {
    expect(formatZodError(failure([1], z.array(z.string())))).toBe(
      'Validation error: Invalid input: expected string, received number at index 0'
    );
    expect(formatZodError(failure(5, z.string()))).toBe(
      'Validation error: Invalid input: expected string, received number'
    );
  });

  it('lists each branch of a union of primitives joined by " or "', () => {
    expect(formatZodError(failure({ v: true }, z.object({ v: z.union([z.string(), z.number()]) })))).toBe(
      'Validation error: Invalid input: expected string, received boolean at "v" or ' +
        'Invalid input: expected number, received boolean at "v"'
    );
  });

  it('lists each branch of a union of objects with its full path', () => {
    const union = z.object({ v: z.union([z.object({ a: z.string() }), z.object({ b: z.number() })]) });
    expect(formatZodError(failure({ v: { a: 1, b: 'x' } }, union))).toBe(
      'Validation error: Invalid input: expected string, received number at "v.a" or ' +
        'Invalid input: expected number, received string at "v.b"'
    );
  });

  it('collapses union branches that format identically', () => {
    expect(formatZodError(failure(5, z.union([z.string(), z.string()])))).toBe(
      'Validation error: Invalid input: expected string, received number'
    );
  });

  it('names the bad discriminator of a discriminated union', () => {
    const union = z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('a'), x: z.string() }),
      z.object({ kind: z.literal('b'), y: z.number() }),
    ]);
    expect(formatZodError(failure({ kind: 'zzz' }, union))).toBe(
      "Validation error: Invalid discriminator value. Expected 'a' | 'b' at \"kind\""
    );
  });

  it('quotes keys that are not identifiers and escapes embedded quotes', () => {
    const odd = z.object({ '1-2': z.object({ 'x"y': z.string() }) });
    expect(formatZodError(failure({ '1-2': {} }, odd))).toBe(
      'Validation error: Invalid input: expected string, received undefined at "["1-2"]["x\\"y"]"'
    );
  });

  it('never carries the raw issue objects', () => {
    const message = formatZodError(failure({}));
    expect(message).not.toContain('invalid_type');
    expect(message).not.toContain('"path"');
  });
});

describe('isUrlBlockedError', () => {
  it('returns true for a real UrlBlockedError, which is also a 400 BadRequestError', () => {
    const err = new UrlBlockedError('URL blocked for security reasons');
    expect(isUrlBlockedError(err)).toBe(true);
    expect(err).toBeInstanceOf(BadRequestError);
    expect(err.statusCode).toBe(HttpStatus.BadRequest);
  });

  it('returns true for an error from another module realm that only carries the name', () => {
    expect(isUrlBlockedError(Object.assign(new BadRequestError('blocked'), { name: 'UrlBlockedError' }))).toBe(true);
  });

  it('returns false for a plain BadRequestError and for non-errors', () => {
    expect(isUrlBlockedError(new BadRequestError('Unsupported file type'))).toBe(false);
    expect(isUrlBlockedError(undefined)).toBe(false);
    expect(isUrlBlockedError(null)).toBe(false);
  });
});

describe('isChunkClaimLostError', () => {
  it('returns true for a real ChunkClaimLostError', () => {
    expect(isChunkClaimLostError(new ChunkClaimLostError('ff1'))).toBe(true);
  });

  // The `.name` arm is the point: `instanceof` fails if `@bike4mind/common` is ever resolved as
  // two module realms across a package boundary (e.g. services -> apps/client). Only this test
  // exercises the real dual-check - fabFileChunk.test.ts mocks this module and re-declares its own
  // copy of ChunkClaimLostError, so it never loads the real function.
  it('returns true for a same-named error from another module realm', () => {
    const crossRealm = Object.assign(new Error('cross-realm'), { name: 'ChunkClaimLostError' });
    expect(isChunkClaimLostError(crossRealm)).toBe(true);
  });

  it('returns false for unrelated errors and non-errors', () => {
    expect(isChunkClaimLostError(new Error('nope'))).toBe(false);
    expect(isChunkClaimLostError(null)).toBe(false);
    expect(isChunkClaimLostError(undefined)).toBe(false);
  });
});

describe('DuplicateFabFileError / isDuplicateFabFileError', () => {
  it('carries the matched existing file and the newly-fetched title', () => {
    const existing = { id: 'fab-1' } as never;
    const err = new DuplicateFabFileError(existing, 'A New Title');
    expect(err.existing).toBe(existing);
    expect(err.fetchedTitle).toBe('A New Title');
    expect(err.name).toBe('DuplicateFabFileError');
  });

  it('returns true for a real DuplicateFabFileError', () => {
    expect(isDuplicateFabFileError(new DuplicateFabFileError({} as never, 'x'))).toBe(true);
  });

  // Same cross-package-boundary concern as isChunkClaimLostError above (thrown in
  // @bike4mind/services, caught in apps/client) - only this test exercises the real dual-check.
  it('returns true for a same-named error from another module realm', () => {
    const crossRealm = Object.assign(new Error('cross-realm'), { name: 'DuplicateFabFileError' });
    expect(isDuplicateFabFileError(crossRealm)).toBe(true);
  });

  it('returns false for unrelated errors and non-errors', () => {
    expect(isDuplicateFabFileError(new Error('nope'))).toBe(false);
    expect(isDuplicateFabFileError(null)).toBe(false);
    expect(isDuplicateFabFileError(undefined)).toBe(false);
  });
});

describe('PermissionDeniedError', () => {
  it('has correct toolName and message', () => {
    const err = new PermissionDeniedError('web_search', { query: 'test' });
    expect(err.toolName).toBe('web_search');
    expect(err.toolArgs).toEqual({ query: 'test' });
    expect(err.message).toContain('web_search');
    expect(err.name).toBe('PermissionDeniedError');
    expect(err).toBeInstanceOf(Error);
  });
});

describe('StorageLimitError', () => {
  const info: StorageLimitErrorInfo = {
    errorCode: 'storage_limit_exceeded',
    used_bytes: 800_000,
    limit_bytes: 1_000_000,
    requested_bytes: 300_000,
    owner: 'user',
  };

  it('is a 400 BadRequestError that carries its info as additionalInfo', () => {
    const err = new StorageLimitError('whatever', info);
    expect(err).toBeInstanceOf(BadRequestError);
    expect(err.statusCode).toBe(400);
    expect(err.additionalInfo).toEqual(info);
  });

  it('is recognised by class, and by name plus a valid info across a module boundary', () => {
    expect(isStorageLimitError(new StorageLimitError('x', info))).toBe(true);
    const foreign = Object.assign(new Error('x'), { name: 'StorageLimitError', info });
    expect(isStorageLimitError(foreign)).toBe(true);
  });

  it('rejects a lookalike without a valid info, and unrelated values', () => {
    expect(isStorageLimitError(Object.assign(new Error('x'), { name: 'StorageLimitError' }))).toBe(false);
    expect(
      isStorageLimitError(
        Object.assign(new Error('x'), { name: 'StorageLimitError', info: { ...info, errorCode: 'nope' } })
      )
    ).toBe(false);
    expect(isStorageLimitError(new BadRequestError('File size exceeds storage limit'))).toBe(false);
    expect(isStorageLimitError(null)).toBe(false);
  });

  it('parses a response body that carries the info and ignores the envelope around it', () => {
    expect(parseStorageLimitErrorInfo({ ...info, error: 'x', request_id: 'r' })).toEqual(info);
  });

  it('parses nothing from a body with an unknown code or negative bytes', () => {
    expect(parseStorageLimitErrorInfo({ ...info, errorCode: 'insufficient_credits' })).toBeUndefined();
    expect(parseStorageLimitErrorInfo({ ...info, used_bytes: -1 })).toBeUndefined();
    expect(parseStorageLimitErrorInfo({ error: 'x' })).toBeUndefined();
  });

  it('redacts to the code and owner, which every reader still recognises and words', () => {
    const redacted = redactStorageLimitError(new StorageLimitError('x', info));

    expect(redacted.additionalInfo).toStrictEqual({ errorCode: 'storage_limit_exceeded', owner: 'user' });
    expect(isStorageLimitError(redacted)).toBe(true);
    expect(parseStorageLimitErrorInfo({ error: 'x', ...redacted.info })).toStrictEqual(redacted.info);
    expect(redacted.message).toBe(describeStorageLimitError(redacted.info, String));
    expect(describeStorageLimitError({ errorCode: 'org_storage_limit_exceeded', owner: 'org' }, String)).toBe(
      "This change would exceed the organization's storage limit."
    );
  });

  it('parses nothing from a body that has some byte counts but not all', () => {
    expect(parseStorageLimitErrorInfo({ errorCode: 'storage_limit_exceeded', owner: 'user', used_bytes: 5 })).toBe(
      undefined
    );
  });

  it('words each code from its numbers with the supplied byte formatter', () => {
    const formatBytes = (bytes: number) => `${bytes} B`;
    expect(describeStorageLimitError(info, formatBytes)).toBe(
      'Not enough storage: you are using 800000 B of 1000000 B, and this upload needs 300000 B. Free up at least 100000 B to continue.'
    );
    expect(
      describeStorageLimitError(
        { ...info, errorCode: 'org_storage_limit_exceeded', owner: 'org', used_bytes: 0 },
        formatBytes
      )
    ).toBe("This upload (300000 B) is larger than your organization's storage limit of 1000000 B.");
    expect(describeStorageLimitError({ ...info, errorCode: 'file_too_large', used_bytes: 0 }, formatBytes)).toBe(
      'This file (300000 B) is larger than the maximum file size of 1000000 B.'
    );
  });
});

describe('CompletionUsageRecordingError', () => {
  it.each([400, 503])('preserves both original identities and status%s without exposing their messages', status => {
    const provider = Object.assign(new Error('private provider body'), { status });
    const recording = new Error('private database detail');
    const error = new CompletionUsageRecordingError(provider, recording);
    expect(error).toBeInstanceOf(HTTPError);
    expect(error.statusCode).toBe(status);
    expect(error.providerError).toBe(provider);
    expect(error.recordingError).toBe(recording);
    expect((error.cause as AggregateError).errors).toEqual([provider, recording]);
    expect(error.message).not.toContain('private');
    expect(error.additionalInfo).toEqual({ usageRecording: 'unconfirmed', providerRetryAllowed: false });
  });
  it('recognizes the existing cross-module name convention and rejects unrelated errors', () => {
    expect(isCompletionUsageRecordingError(new CompletionUsageRecordingError(new Error(), new Error()))).toBe(true);
    expect(
      isCompletionUsageRecordingError(
        Object.assign(new Error('other realm'), { name: 'CompletionUsageRecordingError' })
      )
    ).toBe(true);
    expect(isCompletionUsageRecordingError(new Error('CompletionUsageRecordingError'))).toBe(false);
    expect(isCompletionUsageRecordingError({ name: 'CompletionUsageRecordingError' })).toBe(false);
  });
});
