import { describe, expect, it } from 'vitest';
import { defineCheck } from './checks';
import { main, USAGE, type CliIo } from './cli';
import { createStatusHandler, type StatusHandler } from './handler';

const TOKEN = 'cli-test-token';

function io(handler?: StatusHandler, env: Record<string, string> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const requests: Request[] = [];
  const value: CliIo = {
    env,
    stdout: line => out.push(line),
    stderr: line => err.push(line),
    fetch: (async (input: RequestInfo | URL) => {
      const request = input as Request;
      requests.push(request);
      if (!handler) throw new Error('no handler');
      return handler(request);
    }) as typeof fetch,
  };
  return { value, out, err, requests };
}

function kitHandler(): StatusHandler {
  return createStatusHandler({ checks: [defineCheck('db', () => 'ok')], detailToken: TOKEN });
}

describe('b4m-status-kit-conformance', () => {
  it('prints help and exits 0', async () => {
    const { value, out } = io();
    expect(await main(['--help'], value)).toBe(0);
    expect(out).toEqual([USAGE]);
  });

  it('exits 2 on usage errors', async () => {
    for (const argv of [
      [],
      ['a', 'b'],
      ['not a url'],
      ['ftp://product.test'],
      ['https://product.test', '--timeout', '0'],
      ['--bogus'],
    ]) {
      const { value, err } = io();
      expect(await main(argv, value)).toBe(2);
      expect(err.join('\n')).toContain('Usage:');
    }
  });

  it('refuses to send the token over plain http to a remote host', async () => {
    const { value, err, requests } = io(kitHandler(), { STATUS_DETAIL_TOKEN: TOKEN });
    expect(await main(['http://product.test/api/status'], value)).toBe(2);
    expect(err.join('\n')).toMatch(/plain http/);
    expect(requests).toHaveLength(0);
  });

  it('allows plain http to a loopback host', async () => {
    const { value } = io(kitHandler(), { STATUS_DETAIL_TOKEN: TOKEN });
    expect(await main(['http://localhost:3000/api/status'], value)).toBe(0);
  });

  it('exits 0 for a conforming endpoint and reads the token from the environment', async () => {
    const { value, out, requests } = io(kitHandler(), { STATUS_DETAIL_TOKEN: TOKEN });
    expect(await main(['https://product.test/api/status'], value)).toBe(0);
    expect(out.filter(line => line.startsWith('PASS'))).toHaveLength(6);
    expect(out.join('\n')).toContain('6 passed, 0 failed, 0 skipped against https://product.test/api/status');
    expect(requests.some(request => request.headers.get('authorization') === `Bearer ${TOKEN}`)).toBe(true);
  });

  it('reads the token from --token-env and skips the detailed tier without one', async () => {
    const named = io(kitHandler(), { STAGING_TOKEN: TOKEN });
    expect(await main(['https://product.test/api/status', '--token-env', 'STAGING_TOKEN'], named.value)).toBe(0);
    expect(named.out.join('\n')).toContain('0 skipped');

    const none = io(kitHandler());
    expect(await main(['https://product.test/api/status'], none.value)).toBe(0);
    expect(none.out.join('\n')).toContain('1 skipped');
    expect(none.out.join('\n')).toContain('Set STATUS_DETAIL_TOKEN to also check the detailed tier.');
  });

  it('exits 1 when a check fails and prints JSON on request', async () => {
    const broken: StatusHandler = async () => new Response('nope', { status: 404 });
    const { value, out } = io(broken);
    expect(await main(['https://product.test/api/status', '--json'], value)).toBe(1);
    const report = JSON.parse(out.join('\n'));
    expect(report.ok).toBe(false);
    expect(report.failures[0].message).toMatch(/HTTP 404/);
  });
});
