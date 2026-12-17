import { z, ZodError } from 'zod';
import { UPGRADE_REQUIRED_ERROR_CODE, type ApiErrorCode } from './apiErrorCodes';
import type { IFabFileDocument } from './types/entities/FabFileTypes';

/** A recoverable tool refusal returned to the model so it can correct its request. */
export class ExpectedToolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ExpectedToolError';
  }
}

export function isExpectedToolError(error: unknown): error is ExpectedToolError {
  return error instanceof ExpectedToolError || (error instanceof Error && error.name === 'ExpectedToolError');
}

// ---------- HTTP errors (canonical location) ----------

export enum HttpStatus {
  Ok = 200,
  Created = 201,
  BadRequest = 400,
  Unauthorized = 401,
  Forbidden = 403,
  NotFound = 404,
  MethodNotAllowed = 405,
  Conflict = 409,
  UnprocessableEntity = 422,
  UpgradeRequired = 426,
  TooManyRequests = 429,
  InternalServerError = 500,
  BadGateway = 502,
  ServiceUnavailable = 503,
  GatewayTimeout = 504,
}

// Shared by every loaded copy of this package. The ChatCompletion service runs under tsx and loads both the CJS and
// the ESM build (apps/client/server/chatCompletion/esmWorkspacePackages.mjs), so an error thrown from server-utils
// would otherwise fail `instanceof HTTPError` in apps/client code and be answered as a 500.
const HTTP_ERROR_BRAND = Symbol.for('bike4mind.httpError');

export class HTTPError extends Error {
  /** Also matches an HTTPError from another copy of this package. Subclass checks keep the plain prototype test. */
  static [Symbol.hasInstance](value: unknown): boolean {
    if (Function.prototype[Symbol.hasInstance].call(this, value)) return true;
    return this === HTTPError && typeof value === 'object' && value !== null && HTTP_ERROR_BRAND in value;
  }

  /**
   * Set on a 5xx that reports a third party's failure the server handled correctly (a source site
   * timing out), so `errorHandler` logs it at warn rather than paging as a server fault.
   */
  public expected?: boolean;

  constructor(
    public statusCode: number,
    message?: string,
    public additionalInfo?: Record<string, unknown>
  ) {
    super(message);
    this.name = 'HTTPError';
    Object.defineProperty(this, HTTP_ERROR_BRAND, { value: true });
  }
}

export const COMPLETION_USAGE_RECORDING_ERROR_MESSAGE =
  'The completion failed and usage recording could not be confirmed. Do not retry this request.';

export class CompletionUsageRecordingError extends HTTPError {
  constructor(
    readonly providerError: unknown,
    readonly recordingError: unknown
  ) {
    const status =
      (providerError as { statusCode?: number; status?: number } | undefined)?.statusCode ??
      (providerError as { status?: number } | undefined)?.status;
    super(
      Number.isInteger(status) && status! >= 400 && status! <= 599 ? status! : 500,
      COMPLETION_USAGE_RECORDING_ERROR_MESSAGE,
      { usageRecording: 'unconfirmed', providerRetryAllowed: false }
    );
    this.name = 'CompletionUsageRecordingError';
    this.cause = new AggregateError([providerError, recordingError]);
  }
}

export function isCompletionUsageRecordingError(error: unknown): error is CompletionUsageRecordingError {
  return (
    error instanceof CompletionUsageRecordingError ||
    (error instanceof Error && error.name === 'CompletionUsageRecordingError')
  );
}

export class InternalServerError extends HTTPError {
  constructor(
    message?: string,
    public additionalInfo?: Record<string, unknown>
  ) {
    super(HttpStatus.InternalServerError, message, additionalInfo);
    this.name = 'InternalServerError';
  }
}

export class NotFoundError extends HTTPError {
  constructor(
    message?: string,
    public additionalInfo?: Record<string, unknown>
  ) {
    super(HttpStatus.NotFound, message, additionalInfo);
    this.name = 'NotFoundError';
  }
}

export class UnprocessableEntityError extends HTTPError {
  constructor(
    message?: string,
    public additionalInfo?: Record<string, unknown>
  ) {
    super(HttpStatus.UnprocessableEntity, message, additionalInfo);
    this.name = 'UnprocessableEntityError';
  }
}

export class BadRequestError extends HTTPError {
  constructor(
    message?: string,
    public additionalInfo?: Record<string, unknown>
  ) {
    super(HttpStatus.BadRequest, message, additionalInfo);
    this.name = 'BadRequestError';
  }
}

/**
 * An outbound fetch refused by the SSRF guard. Still a 400, but its message can name the resolved
 * address, so callers that echo a BadRequestError to end users must exclude it with
 * `isUrlBlockedError`.
 */
export class UrlBlockedError extends BadRequestError {
  constructor(message?: string) {
    super(message);
    this.name = 'UrlBlockedError';
  }
}

/**
 * The one exclusion every echo site shares, so a new site cannot drop it by writing its own check.
 * Name-matched as well as `instanceof`, like `isZodError`, because the error is thrown in one
 * package and caught in another across a possible module-realm split. Returns boolean rather than a
 * type guard: UrlBlockedError adds no members to BadRequestError, so a guard would narrow the
 * negated branch at the call sites to `never`.
 */
export function isUrlBlockedError(err: unknown): boolean {
  return Boolean(err && (err instanceof UrlBlockedError || (err as Error).name === 'UrlBlockedError'));
}

/** Narrows API_ERROR_CODES to the storage refusals (CONVENTIONS.md section 1). */
export const STORAGE_ERROR_CODES = [
  'storage_limit_exceeded',
  'org_storage_limit_exceeded',
  'file_too_large',
] as const satisfies readonly ApiErrorCode[];
export const StorageErrorCodeSchema = z.enum(STORAGE_ERROR_CODES);
export type StorageErrorCode = z.infer<typeof StorageErrorCodeSchema>;

/**
 * Machine-readable detail of a storage refusal, spread into the error body by errorHandler. Branch on
 * `errorCode`, never on the human message. `used_bytes` is the user's cumulative usage for a user quota
 * refusal and 0 for the per-file ceilings (organizations track no cumulative usage, and the file-size
 * cap has none), so `limit_bytes` is the cap that `requested_bytes` ran into in every case.
 */
export const StorageLimitErrorInfoSchema = z.object({
  errorCode: StorageErrorCodeSchema.describe(
    'Stable refusal code: `storage_limit_exceeded` (your total storage), `org_storage_limit_exceeded` (the organization limit), or `file_too_large` (the per-file size limit). Branch on this, not on the message.'
  ),
  used_bytes: z
    .number()
    .nonnegative()
    .describe('Bytes already stored against the limit. 0 for `org_storage_limit_exceeded` and `file_too_large`.'),
  limit_bytes: z.number().nonnegative().describe('The limit, in bytes, that the request ran into.'),
  requested_bytes: z.number().nonnegative().describe('Size of the refused upload, in bytes.'),
  owner: z
    .enum(['user', 'org'])
    .describe('Whose limit was hit: `user` or `org`. Always `user` for `file_too_large`, a platform-wide cap.'),
});
export type StorageLimitErrorInfo = z.infer<typeof StorageLimitErrorInfoSchema>;

/**
 * The refusal a caller gets when the limit belongs to someone else (an update-share editor growing
 * another user's file): the code and whose limit, without that owner's byte counts.
 */
export const RedactedStorageLimitErrorInfoSchema = StorageLimitErrorInfoSchema.pick({
  errorCode: true,
  owner: true,
}).extend({
  // Absent, so a full body with a bad count is rejected rather than read as redacted.
  used_bytes: z.never().optional(),
  limit_bytes: z.never().optional(),
  requested_bytes: z.never().optional(),
});
export type RedactedStorageLimitErrorInfo = z.infer<typeof RedactedStorageLimitErrorInfoSchema>;
export type AnyStorageLimitErrorInfo = StorageLimitErrorInfo | RedactedStorageLimitErrorInfo;

const AnyStorageLimitErrorInfoSchema = z.union([StorageLimitErrorInfoSchema, RedactedStorageLimitErrorInfoSchema]);

export const hasStorageUsage = (info: AnyStorageLimitErrorInfo): info is StorageLimitErrorInfo =>
  info.used_bytes !== undefined;

/** 400 for a quota or per-file size refusal; the status stays 400 so existing clients keep working. */
export class StorageLimitError extends BadRequestError {
  constructor(
    message: string,
    public readonly info: AnyStorageLimitErrorInfo
  ) {
    super(message, info);
    this.name = 'StorageLimitError';
  }
}

/** The same refusal with the byte counts dropped, for a caller who does not own the limit. */
export function redactStorageLimitError(error: StorageLimitError): StorageLimitError {
  const info: RedactedStorageLimitErrorInfo = { errorCode: error.info.errorCode, owner: error.info.owner };
  return new StorageLimitError(describeStorageLimitError(info, String), info);
}

/** Name fallback for the same cross-module-realm reason as `isConcurrencyConflictError`. */
export function isStorageLimitError(err: unknown): err is StorageLimitError {
  return Boolean(
    err instanceof StorageLimitError ||
    (err instanceof Error &&
      err.name === 'StorageLimitError' &&
      AnyStorageLimitErrorInfoSchema.safeParse((err as { info?: unknown }).info).success)
  );
}

/** The storage detail on an error response body, or undefined when the body carries none. */
export function parseStorageLimitErrorInfo(body: unknown): AnyStorageLimitErrorInfo | undefined {
  const parsed = AnyStorageLimitErrorInfoSchema.safeParse(body);
  return parsed.success ? parsed.data : undefined;
}

/**
 * The one user-facing wording for a storage refusal, built from the numbers so rewording the thrown message
 * cannot change it. The caller supplies the byte formatter so the app's own units stay the single source.
 */
export function describeStorageLimitError(
  info: AnyStorageLimitErrorInfo,
  formatBytes: (bytes: number) => string
): string {
  if (!hasStorageUsage(info)) {
    return info.owner === 'org'
      ? "This change would exceed the organization's storage limit."
      : "This change would exceed the file owner's storage limit.";
  }
  const { errorCode, used_bytes, limit_bytes, requested_bytes } = info;
  switch (errorCode) {
    case 'storage_limit_exceeded': {
      const bytesToFree = used_bytes + requested_bytes - limit_bytes;
      return (
        `Not enough storage: you are using ${formatBytes(used_bytes)} of ${formatBytes(limit_bytes)}, ` +
        `and this upload needs ${formatBytes(requested_bytes)}. Free up at least ${formatBytes(bytesToFree)} to continue.`
      );
    }
    case 'org_storage_limit_exceeded':
      return `This upload (${formatBytes(requested_bytes)}) is larger than your organization's storage limit of ${formatBytes(limit_bytes)}.`;
    case 'file_too_large':
      return `This file (${formatBytes(requested_bytes)}) is larger than the maximum file size of ${formatBytes(limit_bytes)}.`;
  }
}

export class UnauthorizedError extends HTTPError {
  constructor(
    message?: string,
    public additionalInfo?: Record<string, unknown>
  ) {
    super(HttpStatus.Unauthorized, message, additionalInfo);
    this.name = 'UnauthorizedError';
  }
}

export class ForbiddenError extends HTTPError {
  constructor(
    message?: string,
    public additionalInfo?: Record<string, unknown>
  ) {
    super(HttpStatus.Forbidden, message, additionalInfo);
    this.name = 'ForbiddenError';
  }
}

/**
 * A 403 raised by a tool when the account lost AI access mid-turn. Terminal for the tool loop
 * (`isTerminalToolError`, `@bike4mind/llm-adapters`): it ends the turn instead of going back to the model.
 */
export class AiAccessRefusedError extends ForbiddenError {}

/** 405: the route exists but does not serve this HTTP method. Set an `Allow` header before throwing. */
export class MethodNotAllowedError extends HTTPError {
  constructor(
    message?: string,
    public additionalInfo?: Record<string, unknown>
  ) {
    super(HttpStatus.MethodNotAllowed, message, additionalInfo);
    this.name = 'MethodNotAllowedError';
  }
}

/** 409: the request conflicts with current state - e.g. a per-user concurrency cap. */
export class ConflictError extends HTTPError {
  constructor(
    message?: string,
    public additionalInfo?: Record<string, unknown>
  ) {
    super(HttpStatus.Conflict, message, additionalInfo);
    this.name = 'ConflictError';
  }
}

/**
 * Thrown by a lake-memory writer while the lake's memory is being moved to a new owner. A 409 so a
 * request route tells the caller to retry; a queue handler rethrows so the message is redelivered.
 */
export class LakeMemoryFencedError extends ConflictError {
  constructor(additionalInfo?: Record<string, unknown>) {
    super('Lake memory is being moved to a new owner; retry shortly', { retryable: true, ...additionalInfo });
    this.name = 'LakeMemoryFencedError';
  }
}

export function isLakeMemoryFencedError(err: unknown): err is LakeMemoryFencedError {
  return err instanceof LakeMemoryFencedError || (err instanceof Error && err.name === 'LakeMemoryFencedError');
}

/**
 * Thrown by `BaseRepository.updateGuarded` when a version-guarded write matches no document because a
 * concurrent writer advanced the doc's `__v` since this caller read it - a lost optimistic-concurrency
 * race. Extends ConflictError so an uncaught one surfaces as a retryable 409 rather than a 500; a
 * caller that can re-read and re-apply should catch it. Uses the `.name` fallback guard below for the
 * same cross-module-realm reason as `isChunkClaimLostError`.
 */
export class ConcurrencyConflictError extends ConflictError {
  constructor(
    public readonly modelName: string,
    additionalInfo?: Record<string, unknown>
  ) {
    super(`Concurrent modification of ${modelName}: the document changed since it was read`, additionalInfo);
    this.name = 'ConcurrencyConflictError';
  }
}

export function isConcurrencyConflictError(err: unknown): err is ConcurrencyConflictError {
  return Boolean(
    err && (err instanceof ConcurrencyConflictError || (err as Error).name === 'ConcurrencyConflictError')
  );
}

/** 502: an upstream we depend on failed. The caller's request was well-formed. */
export class BadGatewayError extends HTTPError {
  constructor(
    message?: string,
    public additionalInfo?: Record<string, unknown>
  ) {
    super(HttpStatus.BadGateway, message, additionalInfo);
    this.name = 'BadGatewayError';
  }
}

/** 504: an upstream we depend on did not answer in time. Retrying later may succeed. */
export class GatewayTimeoutError extends HTTPError {
  constructor(
    message?: string,
    public additionalInfo?: Record<string, unknown>
  ) {
    super(HttpStatus.GatewayTimeout, message, additionalInfo);
    this.name = 'GatewayTimeoutError';
  }
}

/** 503: a dependency we need (the database) is unreachable right now. Retrying later may succeed. */
export class ServiceUnavailableError extends HTTPError {
  constructor(
    message?: string,
    public additionalInfo?: Record<string, unknown>
  ) {
    super(HttpStatus.ServiceUnavailable, message, additionalInfo);
    this.name = 'ServiceUnavailableError';
  }
}

export class TooManyRequestsError extends HTTPError {
  constructor(
    message?: string,
    public additionalInfo?: Record<string, unknown>
  ) {
    super(HttpStatus.TooManyRequests, message, additionalInfo);
    this.name = 'TooManyRequestsError';
  }
}

/**
 * 429 from the content-moderation throttle. An expected, user-facing policy outcome, distinct
 * from a provider rate limit so failure handling can classify it by type, not message text.
 */
export class ModerationThrottleError extends TooManyRequestsError {
  constructor(message?: string, additionalInfo?: Record<string, unknown>) {
    super(message, additionalInfo);
    this.name = 'ModerationThrottleError';
  }
}

/**
 * 426: the request declared (X-Client-Name + X-Client-Version) a client build older than
 * the minimum configured for that client. The body names the minimum so the client can
 * tell its user exactly what to install (CONVENTIONS.md section 9).
 */
export class UpgradeRequiredError extends HTTPError {
  constructor(clientName: string, clientVersion: string, minimumVersion: string) {
    super(
      HttpStatus.UpgradeRequired,
      `${clientName} ${clientVersion} is no longer supported. Upgrade to ${minimumVersion} or later.`,
      { errorCode: UPGRADE_REQUIRED_ERROR_CODE, client_name: clientName, minimum_version: minimumVersion }
    );
    this.name = 'UpgradeRequiredError';
  }
}

export class CorruptedFileError extends HTTPError {
  constructor(
    fileName: string,
    fileType: string,
    corruptionDetails?: string,
    public additionalInfo?: Record<string, unknown>
  ) {
    const message = `File '${fileName}' (${fileType}) appears to be corrupted${corruptionDetails ? `: ${corruptionDetails}` : ''}. Please try uploading the file again.`;
    super(HttpStatus.UnprocessableEntity, message, additionalInfo);
    this.name = 'CorruptedFileError';
  }
}

/** User-facing; persisted as `FabFile.error` and shown in chat notices. */
export const PASSWORD_PROTECTED_PDF_MESSAGE =
  'This PDF is password-protected. Remove the password and upload it again.';

/**
 * A PDF that cannot be opened without a password. An expected user outcome, not a fault: callers
 * record the message on the file, log at warn and do not retry.
 */
export class PasswordProtectedFileError extends HTTPError {
  constructor() {
    super(HttpStatus.UnprocessableEntity, PASSWORD_PROTECTED_PDF_MESSAGE);
    this.name = 'PasswordProtectedFileError';
  }
}

/**
 * Matches pdf.js's `PasswordException` (unpdf surfaces it unwrapped) and the mapped
 * `PasswordProtectedFileError`, by name rather than message text. pdf.js's `code` (a
 * PasswordResponses value) is not used: it is not unique across pdf.js exceptions.
 */
export function isPasswordProtectedPdfError(err: unknown): boolean {
  if (err instanceof PasswordProtectedFileError) return true;
  if (!err || typeof err !== 'object') return false;
  const { name } = err as { name?: unknown };
  return name === 'PasswordException' || name === 'PasswordProtectedFileError';
}

/**
 * Thrown by `chunkFabfile`'s guarded-write ownership check (#1802): the run's claim stamp no longer
 * matches `FabFile.chunkClaimedAt`, meaning a stale-claim takeover already reassigned this file to a
 * successor mid-run. Not a failure - the successor is doing the work. Deliberately NOT an HTTPError:
 * this is an internal worker control-flow signal, not an API response shape. Callers must treat it as
 * a benign no-op (no retry, no failure/DLQ accounting) - see `isTransientTransactionError`, which this
 * does not match, and the queue handler's catch in `fabFileChunk.ts`.
 */
export class ChunkClaimLostError extends Error {
  constructor(public fabFileId: string) {
    super(`Chunk claim for FabFile ${fabFileId} was lost to a successor mid-run`);
    this.name = 'ChunkClaimLostError';
  }
}

/**
 * `ChunkClaimLostError` is thrown in `@bike4mind/services` and caught in `apps/client` - a bare
 * `instanceof` across that package boundary breaks if `@bike4mind/common` is ever resolved as two
 * distinct module realms (mirrors `isZodError` below, same reason). A miss here would silently
 * misroute every lost-claim case into the failure/DLQ path.
 */
export function isChunkClaimLostError(err: unknown): err is ChunkClaimLostError {
  return Boolean(err && (err instanceof ChunkClaimLostError || (err as Error).name === 'ChunkClaimLostError'));
}

export function isZodError(err: unknown): err is ZodError {
  return Boolean(err && (err instanceof ZodError || (err as ZodError).name === 'ZodError'));
}

const ZOD_IDENTIFIER = /[$_\p{ID_Start}][$\u200c\u200d\p{ID_Continue}]*/u;

function zodPathKey(key: PropertyKey): string {
  return typeof key === 'symbol' ? (key.description ?? '') : String(key);
}

function formatZodPath(path: readonly PropertyKey[]): string {
  if (path.length === 1) return zodPathKey(path[0]) || '""';
  return path.reduce<string>((acc, key) => {
    if (typeof key === 'number') return `${acc}[${key}]`;
    const name = zodPathKey(key);
    if (name.includes('"')) return `${acc}["${name.replace(/"/g, '\\"')}"]`;
    if (!ZOD_IDENTIFIER.test(name)) return `${acc}["${name}"]`;
    return acc.length === 0 ? name : `${acc}.${name}`;
  }, '');
}

function formatZodIssue(issue: z.core.$ZodIssue): string {
  if (issue.code === 'invalid_union' && issue.errors.length > 0) {
    const branches = issue.errors.map(branch =>
      branch.map(sub => formatZodIssue({ ...sub, path: issue.path.concat(sub.path) })).join('; ')
    );
    return Array.from(new Set(branches)).join(' or ');
  }
  let text = issue.message.charAt(0).toUpperCase() + issue.message.slice(1);
  if (issue.path.length > 0) {
    const first = issue.path[0];
    text +=
      issue.path.length === 1 && typeof first === 'number'
        ? ` at index ${first}`
        : ` at "${formatZodPath(issue.path)}"`;
  }
  return text;
}

/**
 * A ZodError as one line: `Validation error: ` then each issue as `<Message> at "<path>"`, joined by `; `,
 * at most `maxIssues` of them. A union issue lists each distinct branch, joined by ` or `. API callers and
 * tests match on this text, so keep it stable.
 */
export function formatZodError(error: ZodError, { maxIssues = 99 }: { maxIssues?: number } = {}): string {
  if (error.issues.length === 0) return error.message;
  const message = error.issues.slice(0, maxIssues).map(formatZodIssue).join('; ');
  return message.length > 0 ? `Validation error: ${message}` : 'Validation error';
}

/**
 * Thrown by `createFabFileByUrl` (`@bike4mind/services`) when the adapter-supplied `checkDuplicate`
 * finds a live match for the fetched content's hash, BEFORE any row is created - so a caller that
 * dedupes never strands a row the way a create-then-check ordering would. A thrown error rather
 * than a changed return type: every other caller (the web URL door, the proposal-admission door)
 * never supplies `checkDuplicate` and so can never see this thrown, keeping their contract exactly
 * as it was before this existed. Lives here (not in `@bike4mind/services`) for the same reason
 * `ChunkClaimLostError` does: thrown in one package, caught in another, so it needs one canonical
 * module identity rather than a per-caller `instanceof` that can miss across module realms.
 */
export class DuplicateFabFileError extends Error {
  constructor(
    /** The already-live FabFile this fetch's content hash matches. */
    public readonly existing: IFabFileDocument,
    /** The title resolved for THIS attempt - what the caller should name the skip. */
    public readonly fetchedTitle: string
  ) {
    // Generic on purpose: this class is thrown for ANY `checkDuplicate` caller, not only the Slack
    // data-lake path - a "data lake" specific message here would misdescribe a future caller that
    // dedupes against something else. Callers that need lake-specific wording build it themselves
    // (see `dataLakeLinkIngest.ts`'s catch, which never reads this message).
    super('Duplicate content already exists');
    this.name = 'DuplicateFabFileError';
  }
}

/**
 * Same cross-package-boundary concern as `isChunkClaimLostError` above: a bare `instanceof` against
 * `DuplicateFabFileError` can miss if `@bike4mind/common` is ever resolved as two distinct module
 * realms. Falls back to `.name`, which the constructor above always sets.
 */
export function isDuplicateFabFileError(err: unknown): err is DuplicateFabFileError {
  return Boolean(err && (err instanceof DuplicateFabFileError || (err as Error).name === 'DuplicateFabFileError'));
}

// ---------- MCP permission errors ----------

/**
 * Error thrown when user denies permission for a tool.
 * This should break the agent loop immediately and return control to the user.
 */
export class PermissionDeniedError extends Error {
  constructor(
    public toolName: string,
    public toolArgs?: unknown
  ) {
    super(`Permission denied for tool: ${toolName}`);
    this.name = 'PermissionDeniedError';
  }
}

/**
 * Thrown by FabFile hard-delete methods when a file has moderationStatus 'blocked'.
 * Blocked files are legal-hold evidence (18 U.S.C. section 2258A) and must not be
 * destroyed. The data-lake sweep and purge callers catch this and skip the file instead
 * of re-throwing for DLQ retry.
 *
 * Lives in @bike4mind/common (not @bike4mind/database) because it is thrown in
 * packages/database and caught in b4m-core/services, which does not depend on the
 * database package. The isLegalHoldError guard handles any cross-realm instanceof edge.
 */
export class LegalHoldError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LegalHoldError';
  }
}

export function isLegalHoldError(err: unknown): err is LegalHoldError {
  return Boolean(err && (err instanceof LegalHoldError || (err as Error).name === 'LegalHoldError'));
}
