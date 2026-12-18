import { MESSAGE_MAX } from './checks';
import {
  CHECK_STATUSES,
  OVERALL_STATUSES,
  type AnonymousStatus,
  type CheckReport,
  type CheckStatus,
  type DetailedStatus,
  type OverallStatus,
} from './types';

export type ParsedStatus = { tier: 'anonymous'; value: AnonymousStatus } | { tier: 'detailed'; value: DetailedStatus };

export type ParseResult = { ok: true; status: ParsedStatus } | { ok: false; error: string };

const MAX_CHECKS = 100;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isOverallStatus(value: unknown): value is OverallStatus {
  return typeof value === 'string' && (OVERALL_STATUSES as readonly string[]).includes(value);
}

function isCheckStatus(value: unknown): value is CheckStatus {
  return typeof value === 'string' && (CHECK_STATUSES as readonly string[]).includes(value);
}

function parseCheck(value: unknown, index: number): CheckReport | string {
  if (!isRecord(value)) return `checks[${index}] is not an object`;
  const { name, status, critical, latencyMs, message } = value;
  if (typeof name !== 'string' || name.length === 0 || name.length > 64) return `checks[${index}].name is invalid`;
  if (!isCheckStatus(status)) return `checks[${index}].status is invalid`;
  if (typeof critical !== 'boolean') return `checks[${index}].critical is invalid`;
  if (typeof latencyMs !== 'number' || !Number.isFinite(latencyMs) || latencyMs < 0) {
    return `checks[${index}].latencyMs is invalid`;
  }
  const report: CheckReport = { name, status, critical, latencyMs };
  if (message !== undefined) {
    if (typeof message !== 'string') return `checks[${index}].message is invalid`;
    report.message = message.slice(0, MESSAGE_MAX);
  }
  return report;
}

/**
 * The hub-side parser for a product's status endpoint. It accepts both tiers, tells them apart by
 * the `checks` key, and drops unknown keys so a newer kit stays readable by an older hub.
 */
export function parseStatusResponse(body: unknown): ParseResult {
  if (!isRecord(body)) return { ok: false, error: 'body is not an object' };
  const { status, checkedAt, schemaVersion, checks } = body;
  if (!isOverallStatus(status)) return { ok: false, error: 'status is invalid' };
  if (typeof checkedAt !== 'string' || Number.isNaN(Date.parse(checkedAt))) {
    return { ok: false, error: 'checkedAt is not a timestamp' };
  }
  if (typeof schemaVersion !== 'number' || !Number.isInteger(schemaVersion) || schemaVersion < 1) {
    return { ok: false, error: 'schemaVersion is invalid' };
  }
  const base: AnonymousStatus = { status, checkedAt, schemaVersion };
  if (checks === undefined) return { ok: true, status: { tier: 'anonymous', value: base } };

  if (!Array.isArray(checks)) return { ok: false, error: 'checks is not an array' };
  if (checks.length > MAX_CHECKS) return { ok: false, error: `more than ${MAX_CHECKS} checks` };
  const reports: CheckReport[] = [];
  for (const [index, check] of checks.entries()) {
    const parsed = parseCheck(check, index);
    if (typeof parsed === 'string') return { ok: false, error: parsed };
    reports.push(parsed);
  }
  return { ok: true, status: { tier: 'detailed', value: { ...base, checks: reports } } };
}
