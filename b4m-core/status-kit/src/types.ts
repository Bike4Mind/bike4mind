// The wire format is parsed by the status hub (see parse.ts); overall states match COMPONENT_STATES in
// b4m-core/common/src/status/stateOrder.ts and must stay in sync with it.

export const STATUS_KIT_SCHEMA_VERSION = 1;

export const CHECK_STATUSES = ['ok', 'degraded', 'down'] as const;
export type CheckStatus = (typeof CHECK_STATUSES)[number];

export const OVERALL_STATUSES = ['operational', 'degraded', 'partial_outage', 'major_outage'] as const;
export type OverallStatus = (typeof OVERALL_STATUSES)[number];

/** What a check function may return: nothing means ok, and a thrown error means down. */
export type CheckRunResult = void | CheckStatus | { status: CheckStatus; message?: string };

export interface Check {
  readonly name: string;
  /** A critical check that is down makes the product a major outage; a non-critical one, a partial outage. */
  readonly critical: boolean;
  readonly timeoutMs: number;
  readonly run: (signal: AbortSignal) => Promise<CheckRunResult> | CheckRunResult;
}

export interface CheckReport {
  name: string;
  status: CheckStatus;
  critical: boolean;
  latencyMs: number;
  /** At most MESSAGE_MAX characters; the message of a thrown error, never a response body. */
  message?: string;
}

/** The anonymous tier: exactly these three keys, so nothing about internals leaks. */
export interface AnonymousStatus {
  status: OverallStatus;
  checkedAt: string;
  schemaVersion: number;
}

export interface DetailedStatus extends AnonymousStatus {
  checks: CheckReport[];
}
