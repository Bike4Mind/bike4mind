import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MailProbeTarget } from '../registry';
import { MAIL_DEGRADED_LATENCY_MS, createSmtpVerifier, mailTransportProbe } from './mailTransport';
import { clock, makeContext } from './__fixtures__/context';
import { startSmtpStub, type SmtpStub } from './__fixtures__/smtpStub';

type SesTarget = Extract<MailProbeTarget, { kind: 'ses' }>;

const SECRET = 'correct-horse-battery';
const credentials = { username: 'mailer', password: SECRET };

describe('mail.transport', () => {
  const stubs: SmtpStub[] = [];
  const stub = async (options?: Parameters<typeof startSmtpStub>[0]) => {
    const started = await startSmtpStub(options);
    stubs.push(started);
    return started;
  };
  afterEach(async () => {
    await Promise.all(stubs.splice(0).map(s => s.close()));
  });

  const smtp = (port: number, auth?: { username: string; password: string }, timeoutMs?: number): MailProbeTarget => ({
    kind: 'smtp',
    verify: createSmtpVerifier({ host: '127.0.0.1', port: String(port), ...auth, timeoutMs }),
  });

  it('is a public-tier partial probe on notifications, every five minutes at 2/2', () => {
    expect(mailTransportProbe).toMatchObject({
      key: 'mail.transport',
      componentKey: 'notifications',
      tier: 'public',
      intervalSec: 300,
      hysteresis: { fail: 2, recover: 2 },
      failImpact: 'partial',
    });
  });

  it('is skipped when mail is not configured', async () => {
    expect(await mailTransportProbe.run(makeContext({ mail: null }))).toEqual({
      outcome: 'skipped',
      errorClass: 'not_configured',
    });
  });

  describe('SMTP', () => {
    it('ok: connects, greets and authenticates without sending a message', async () => {
      const server = await stub({ credentials });
      const result = await mailTransportProbe.run(makeContext({ mail: smtp(server.port, credentials) }));
      expect(result.outcome).toBe('ok');
      expect(server.commands.some(line => /^AUTH PLAIN/i.test(line))).toBe(true);
      expect(server.commands.some(line => /^(MAIL|RCPT|DATA)/i.test(line))).toBe(false);
    });

    it('degraded: a slow handshake', async () => {
      const server = await stub({ credentials });
      const result = await mailTransportProbe.run(
        makeContext({ mail: smtp(server.port, credentials), nowMs: clock(0, MAIL_DEGRADED_LATENCY_MS + 1) })
      );
      expect(result).toMatchObject({ outcome: 'degraded', latencyMs: MAIL_DEGRADED_LATENCY_MS + 1 });
    });

    it('fail: rejected credentials, without echoing the password or the server reply', async () => {
      const server = await stub({ credentials });
      const wrong = { username: 'mailer', password: 'not-the-password' };
      const result = await mailTransportProbe.run(makeContext({ mail: smtp(server.port, wrong) }));
      expect(result).toMatchObject({ outcome: 'fail', errorClass: 'smtp_auth' });
      const text = JSON.stringify(result);
      expect(text).not.toContain(wrong.password);
      expect(text).not.toContain('5.7.8');
      expect(text).not.toContain('stub.test');
    });

    it('fail: nothing is listening', async () => {
      const server = await stub();
      const { port } = server;
      await server.close();
      const result = await mailTransportProbe.run(makeContext({ mail: smtp(port) }));
      expect(result).toMatchObject({ outcome: 'fail', errorClass: 'smtp_connection' });
    });

    it('fail as a timeout when the run is aborted while the server stays silent', async () => {
      const server = await stub({ silent: true });
      const controller = new AbortController();
      const running = mailTransportProbe.run(makeContext({ mail: smtp(server.port), signal: controller.signal }));
      setTimeout(() => controller.abort(), 50);
      expect(await running).toMatchObject({ outcome: 'fail', errorClass: 'timeout' });
    });

    it('makes no connection when the signal is already aborted', async () => {
      const server = await stub({ credentials });
      const signal = AbortSignal.abort();
      const result = await mailTransportProbe.run(makeContext({ mail: smtp(server.port, credentials), signal }));
      expect(result).toMatchObject({ outcome: 'fail', errorClass: 'timeout' });
      await new Promise(resolve => setTimeout(resolve, 50));
      expect(server.connections()).toBe(0);
    });

    it('a silent server ends the probe within its own timeout and the socket goes with it', async () => {
      const server = await stub({ silent: true });
      const began = Date.now();
      const result = await mailTransportProbe.run(makeContext({ mail: smtp(server.port, undefined, 300) }));
      expect(Date.now() - began).toBeLessThan(2_000);
      expect(result).toMatchObject({ outcome: 'fail', errorClass: 'timeout' });
      await vi.waitFor(() => expect(server.ended()).toBe(1), { timeout: 1_000 });
    });

    it('keeps the password on the closure, not on the target', () => {
      const target = smtp(1, credentials);
      expect(Object.keys(target).sort()).toEqual(['kind', 'verify']);
      expect(JSON.stringify(target)).not.toContain(SECRET);
    });

    it('self-host: a relay that takes no auth verifies with no credentials', async () => {
      const server = await stub();
      const result = await mailTransportProbe.run(makeContext({ mail: smtp(server.port) }));
      expect(result.outcome).toBe('ok');
      expect(server.commands.some(line => /^AUTH/i.test(line))).toBe(false);
    });
  });

  describe('SES', () => {
    const ses = (account: SesTarget['account']): MailProbeTarget => ({ kind: 'ses', account });

    it.each([
      ['healthy', { sendingEnabled: true, enforcementStatus: 'HEALTHY' }, 'ok'],
      ['under review', { sendingEnabled: true, enforcementStatus: 'PROBATION' }, 'ok'],
      ['sending disabled', { sendingEnabled: false, enforcementStatus: 'HEALTHY' }, 'fail'],
      ['shut down', { sendingEnabled: true, enforcementStatus: 'SHUTDOWN' }, 'fail'],
    ])('%s account is %s', async (_name, account, outcome) => {
      const result = await mailTransportProbe.run(makeContext({ mail: ses(async () => account), nowMs: clock(0, 30) }));
      expect(result).toMatchObject({ outcome, latencyMs: 30 });
    });

    it('an account under review stays ok and says so in a fixed detail', async () => {
      const result = await mailTransportProbe.run(
        makeContext({ mail: ses(async () => ({ sendingEnabled: true, enforcementStatus: 'PROBATION' })) })
      );
      expect(result).toMatchObject({ outcome: 'ok', errorDetail: 'The account is under review' });
    });

    it('passes the signal to the account read', async () => {
      const account = vi.fn(async () => ({ sendingEnabled: true }));
      const signal = new AbortController().signal;
      await mailTransportProbe.run(makeContext({ mail: ses(account), signal }));
      expect(account).toHaveBeenCalledWith(signal);
    });

    it('fail: an SES error, with a fixed detail that carries none of the SDK message', async () => {
      const result = await mailTransportProbe.run(
        makeContext({ mail: ses(async () => Promise.reject(new Error('sdk-internal-detail-7f3a'))) })
      );
      expect(result).toMatchObject({ outcome: 'fail', errorClass: 'ses_error' });
      expect(JSON.stringify(result)).not.toContain('sdk-internal-detail-7f3a');
    });

    it('fail: a timeout', async () => {
      const abort = Object.assign(new Error('x'), { name: 'AbortError' });
      const result = await mailTransportProbe.run(makeContext({ mail: ses(async () => Promise.reject(abort)) }));
      expect(result).toMatchObject({ outcome: 'fail', errorClass: 'timeout' });
    });

    it('skipped: a role without the read grant is not an outage', async () => {
      const denied = Object.assign(new Error('denied'), { name: 'AccessDeniedException' });
      const result = await mailTransportProbe.run(makeContext({ mail: ses(async () => Promise.reject(denied)) }));
      expect(result).toEqual({ outcome: 'skipped', errorClass: 'not_authorized' });
    });
  });
});
