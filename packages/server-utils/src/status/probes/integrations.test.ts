import { describe, expect, it } from 'vitest';
import type { IntegrationHealthRow } from '../registry';
import { createIntegrationProbe } from './integrations';
import { makeContext } from './__fixtures__/context';

const row = (overrides: Partial<IntegrationHealthRow> = {}): IntegrationHealthRow => ({
  id: 'row-2',
  status: 'healthy',
  configMissing: false,
  latencyMs: 180,
  statusCode: 200,
  error: null,
  checkedAt: new Date('2026-01-01T00:00:00Z'),
  ...overrides,
});

const run = (latest: IntegrationHealthRow | null, lastSeen: string | null = null) =>
  createIntegrationProbe('slack').run(
    makeContext({ integrationHealth: { latest: async () => latest, lastSeenRowId: () => lastSeen } })
  );

describe('integration probe', () => {
  it('is an admin-tier partial-impact probe on the integration row', () => {
    expect(createIntegrationProbe('slack')).toMatchObject({
      key: 'integration.slack',
      componentKey: 'integration-slack',
      tier: 'admin',
      intervalSec: 300,
      failImpact: 'partial',
    });
  });

  it.each([
    ['healthy', { status: 'healthy' as const }, 'ok'],
    ['degraded', { status: 'degraded' as const }, 'degraded'],
    ['unhealthy', { status: 'unhealthy' as const, error: 'HTTP 503', statusCode: 503 }, 'fail'],
    ['config missing', { status: 'unhealthy' as const, configMissing: true }, 'skipped'],
  ])('maps a %s row', async (_name, overrides, outcome) => {
    const result = await run(row(overrides));
    expect(result.outcome).toBe(outcome);
    expect(result.rowId).toBe('row-2');
  });

  it('skips a row it has already read, even a failing one', async () => {
    const result = await run(row({ status: 'unhealthy' }), 'row-2');
    expect(result).toMatchObject({ outcome: 'skipped', errorClass: 'already_seen' });
  });

  it('reads a newer row after an older one', async () => {
    expect((await run(row(), 'row-1')).outcome).toBe('ok');
  });

  it('skips when no row exists', async () => {
    expect(await run(null)).toMatchObject({ outcome: 'skipped', errorClass: 'no_data' });
  });

  it('bounds the stored error text', async () => {
    const result = await run(row({ status: 'unhealthy', error: 'e'.repeat(800) }));
    expect(result.errorDetail).toHaveLength(500);
  });

  it('a failing reader returns a fail instead of throwing', async () => {
    const result = await createIntegrationProbe('slack').run(
      makeContext({
        integrationHealth: {
          latest: async () => {
            throw new Error('db down');
          },
          lastSeenRowId: () => null,
        },
      })
    );
    expect(result).toMatchObject({ outcome: 'fail', errorClass: 'read_error' });
  });
});
