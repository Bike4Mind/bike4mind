import { describe, expect, it, vi } from 'vitest';
import { defineCheck, httpCheck, MESSAGE_MAX, runCheck, runChecks } from './checks';

describe('defineCheck', () => {
  it('defaults to critical with a 5s timeout', () => {
    const check = defineCheck('db', () => 'ok');
    expect(check.critical).toBe(true);
    expect(check.timeoutMs).toBe(5_000);
  });

  it('rejects a bad name or timeout', () => {
    expect(() => defineCheck('Bad Name', () => 'ok')).toThrow(/must match/);
    expect(() => defineCheck('db', () => 'ok', { timeoutMs: 0 })).toThrow(/positive timeoutMs/);
  });
});

describe('runCheck', () => {
  it('treats a void return as ok', async () => {
    const report = await runCheck(defineCheck('db', async () => undefined));
    expect(report).toMatchObject({ name: 'db', status: 'ok', critical: true });
    expect(report.message).toBeUndefined();
  });

  it('passes through a status and bounds the message', async () => {
    const report = await runCheck(
      defineCheck('cache', () => ({ status: 'degraded', message: 'x'.repeat(MESSAGE_MAX + 50) }), { critical: false })
    );
    expect(report.status).toBe('degraded');
    expect(report.critical).toBe(false);
    expect(report.message).toHaveLength(MESSAGE_MAX);
  });

  it('reports a thrown error as down with its message', async () => {
    const report = await runCheck(
      defineCheck('db', () => {
        throw new Error('connection refused');
      })
    );
    expect(report).toMatchObject({ status: 'down', message: 'connection refused' });
  });

  it('reports an invalid result as down', async () => {
    const report = await runCheck(defineCheck('db', () => 'fine' as unknown as 'ok'));
    expect(report).toMatchObject({ status: 'down', message: 'check returned an invalid result' });
  });

  it('times out a hung check and aborts its signal', async () => {
    let aborted = false;
    const check = defineCheck(
      'slow',
      signal =>
        new Promise<void>(() => {
          signal.addEventListener('abort', () => {
            aborted = true;
          });
        }),
      { timeoutMs: 20 }
    );
    const report = await runCheck(check);
    expect(report).toMatchObject({ status: 'down', message: 'timed out after 20ms' });
    expect(aborted).toBe(true);
  });

  it('measures latency with the given clock', async () => {
    const clock = vi.fn().mockReturnValueOnce(1_000).mockReturnValueOnce(1_250);
    const report = await runCheck(
      defineCheck('db', () => 'ok'),
      clock
    );
    expect(report.latencyMs).toBe(250);
  });
});

describe('runChecks', () => {
  it('rejects duplicate names', async () => {
    await expect(runChecks([defineCheck('db', () => 'ok'), defineCheck('db', () => 'ok')])).rejects.toThrow(
      /duplicate check name/
    );
  });

  it('runs every check in order', async () => {
    const reports = await runChecks([defineCheck('a', () => 'ok'), defineCheck('b', () => 'down')]);
    expect(reports.map(r => [r.name, r.status])).toEqual([
      ['a', 'ok'],
      ['b', 'down'],
    ]);
  });
});

describe('httpCheck', () => {
  const respond = (status: number) => vi.fn(async () => new Response('secret body', { status }));

  it('is ok on a 2xx', async () => {
    const report = await runCheck(httpCheck({ name: 'api', url: 'https://example.test/health', fetch: respond(200) }));
    expect(report.status).toBe('ok');
  });

  it('is down on a non-2xx and never echoes the body', async () => {
    const report = await runCheck(httpCheck({ name: 'api', url: 'https://example.test/health', fetch: respond(500) }));
    expect(report).toMatchObject({ status: 'down', message: 'HTTP 500' });
  });

  it('honours a custom expectStatus', async () => {
    const report = await runCheck(
      httpCheck({ name: 'api', url: 'https://example.test', fetch: respond(401), expectStatus: s => s === 401 })
    );
    expect(report.status).toBe('ok');
  });

  it('is degraded when slower than degradedAfterMs', async () => {
    const slow = vi.fn(async () => {
      await new Promise(resolve => setTimeout(resolve, 30));
      return new Response(null, { status: 200 });
    });
    const report = await runCheck(
      httpCheck({ name: 'api', url: 'https://example.test', fetch: slow, degradedAfterMs: 5 })
    );
    expect(report.status).toBe('degraded');
    expect(report.message).toMatch(/^slow response: \d+ms$/);
  });

  it('is down on a network error', async () => {
    const failing = vi.fn(async () => {
      throw new TypeError('fetch failed');
    });
    const report = await runCheck(httpCheck({ name: 'api', url: 'https://example.test', fetch: failing }));
    expect(report).toMatchObject({ status: 'down', message: 'fetch failed' });
  });
});
