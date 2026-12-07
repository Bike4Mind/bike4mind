import { describe, expect, it } from 'vitest';
import { parseStatusResponse } from './parse';

const anonymous = { status: 'operational', checkedAt: '2026-12-04T10:00:00.000Z', schemaVersion: 1 };
const check = { name: 'db', status: 'ok', critical: true, latencyMs: 12 };

describe('parseStatusResponse', () => {
  it('accepts the anonymous tier', () => {
    expect(parseStatusResponse(anonymous)).toEqual({ ok: true, status: { tier: 'anonymous', value: anonymous } });
  });

  it('accepts the detailed tier', () => {
    const body = { ...anonymous, checks: [check, { ...check, name: 'cache', status: 'down', message: 'refused' }] };
    const result = parseStatusResponse(body);
    expect(result).toEqual({ ok: true, status: { tier: 'detailed', value: body } });
  });

  it('drops unknown keys at both levels', () => {
    const result = parseStatusResponse({ ...anonymous, extra: 1, checks: [{ ...check, extra: 2 }] });
    expect(result).toEqual({ ok: true, status: { tier: 'detailed', value: { ...anonymous, checks: [check] } } });
  });

  it('bounds a long message', () => {
    const result = parseStatusResponse({ ...anonymous, checks: [{ ...check, message: 'x'.repeat(2_000) }] });
    expect(result.ok && result.status.tier === 'detailed' && result.status.value.checks[0].message).toHaveLength(500);
  });

  it.each([
    ['a non-object', null, 'body is not an object'],
    ['an array', [], 'body is not an object'],
    ['an unknown status', { ...anonymous, status: 'ok' }, 'status is invalid'],
    ['a bad timestamp', { ...anonymous, checkedAt: 'yesterday' }, 'checkedAt is not a timestamp'],
    ['a bad schemaVersion', { ...anonymous, schemaVersion: 0 }, 'schemaVersion is invalid'],
    ['non-array checks', { ...anonymous, checks: {} }, 'checks is not an array'],
    ['a bad check status', { ...anonymous, checks: [{ ...check, status: 'fail' }] }, 'checks[0].status is invalid'],
    ['a negative latency', { ...anonymous, checks: [{ ...check, latencyMs: -1 }] }, 'checks[0].latencyMs is invalid'],
    [
      'a missing critical',
      { ...anonymous, checks: [{ name: 'db', status: 'ok', latencyMs: 1 }] },
      'checks[0].critical is invalid',
    ],
    ['too many checks', { ...anonymous, checks: Array.from({ length: 101 }, () => check) }, 'more than 100 checks'],
  ])('rejects %s', (_, body, error) => {
    expect(parseStatusResponse(body)).toEqual({ ok: false, error });
  });
});
