import { describe, expect, it, vi } from 'vitest';
import { HostInstallError } from '../install/HostInstaller';
import type { HostProbe } from '../install/hostProbe';
import { sha256Fingerprint, type CapturedHostKey } from './hostKeyCapture';
import { HostKeyReviewer, type HostKeyReviewerOptions } from './hostKeyReviewer';

// A published test key (not any machine's).
const PUBLIC_KEY = 'AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl';
const KEY: CapturedHostKey = {
  host: 'example-host',
  port: 22,
  keyType: 'ssh-ed25519',
  fingerprint: sha256Fingerprint(PUBLIC_KEY),
  knownHostsLine: `example-host ssh-ed25519 ${PUBLIC_KEY}`,
};

function setUp(overrides: Partial<HostKeyReviewerOptions> = {}) {
  const options = {
    destinationOf: vi.fn((hostId: string) => (hostId === 'h1' ? 'example-alias' : null)),
    capture: { capture: vi.fn(async () => KEY) },
    probeWithKey: vi.fn(async () => ({}) as HostProbe),
    recordHostKey: vi.fn(async () => undefined),
    reconnect: vi.fn(),
    ...overrides,
  };
  return { reviewer: new HostKeyReviewer(options), options };
}

describe('HostKeyReviewer', () => {
  it("shows a saved host's key without trusting it, the same for an alias host", async () => {
    const { reviewer, options } = setUp();
    expect(await reviewer.review('h1')).toEqual({
      host: 'example-host',
      port: 22,
      keyType: 'ssh-ed25519',
      fingerprint: KEY.fingerprint,
    });
    expect(options.capture.capture).toHaveBeenCalledWith('example-alias', expect.any(AbortSignal));
    expect(options.recordHostKey).not.toHaveBeenCalled();
  });

  it('trusts the key shown once the machine presents it, then connects', async () => {
    const { reviewer, options } = setUp();
    await reviewer.review('h1');
    await reviewer.trust('h1', KEY.fingerprint);
    expect(options.probeWithKey).toHaveBeenCalledWith('example-alias', KEY, expect.any(AbortSignal));
    expect(options.recordHostKey).toHaveBeenCalledWith('h1', KEY);
    expect(options.reconnect).toHaveBeenCalledWith('h1');
  });

  it('refuses a fingerprint it did not show, or one already used', async () => {
    const { reviewer, options } = setUp();
    await expect(reviewer.trust('h1', KEY.fingerprint)).rejects.toThrow('no longer the one shown');
    await reviewer.review('h1');
    await expect(reviewer.trust('h1', `SHA256:${'B'.repeat(43)}`)).rejects.toThrow('no longer the one shown');
    expect(options.recordHostKey).not.toHaveBeenCalled();
    await reviewer.trust('h1', KEY.fingerprint);
    await expect(reviewer.trust('h1', KEY.fingerprint)).rejects.toThrow('no longer the one shown');
    expect(options.recordHostKey).toHaveBeenCalledTimes(1);
  });

  it('records nothing when the machine then presents another key', async () => {
    const { reviewer, options } = setUp({
      probeWithKey: vi.fn(async () => {
        throw new HostInstallError({
          kind: 'sshFailed',
          detail: 'ssh exited with code 255',
          stderrTail: 'WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!\nHost key verification failed.',
        });
      }),
    });
    await reviewer.review('h1');
    await expect(reviewer.trust('h1', KEY.fingerprint)).rejects.toThrow('different host key');
    expect(options.recordHostKey).not.toHaveBeenCalled();
    expect(options.reconnect).not.toHaveBeenCalled();
  });

  it('records nothing when the check cannot finish, saying why', async () => {
    const { reviewer, options } = setUp({
      probeWithKey: vi.fn(async () => {
        throw new HostInstallError({
          kind: 'sshFailed',
          detail: 'ssh exited with code 255',
          stderrTail: 'dev@example-host: Permission denied (publickey).',
        });
      }),
    });
    await reviewer.review('h1');
    await expect(reviewer.trust('h1', KEY.fingerprint)).rejects.toThrow('SSH sign-in was refused');
    expect(options.recordHostKey).not.toHaveBeenCalled();
  });

  it('lets Trust be tried again after a check that could not finish', async () => {
    let attempts = 0;
    const { reviewer, options } = setUp({
      probeWithKey: vi.fn(async () => {
        attempts += 1;
        if (attempts === 1) {
          throw new HostInstallError({
            kind: 'sshFailed',
            detail: 'ssh exited with code 255',
            stderrTail: 'ssh: connect to host example-host port 22: Operation timed out',
          });
        }
        return {} as HostProbe;
      }),
    });
    await reviewer.review('h1');
    await expect(reviewer.trust('h1', KEY.fingerprint)).rejects.toThrow('nothing was trusted');
    await reviewer.trust('h1', KEY.fingerprint);
    expect(options.recordHostKey).toHaveBeenCalledTimes(1);
  });

  it('records nothing for a host removed while its key was being checked', async () => {
    let present = true;
    const { reviewer, options } = setUp({
      destinationOf: vi.fn(() => (present ? 'example-alias' : null)),
      probeWithKey: vi.fn(async () => {
        present = false;
        return {} as HostProbe;
      }),
    });
    await reviewer.review('h1');
    await expect(reviewer.trust('h1', KEY.fingerprint)).rejects.toThrow('removed');
    expect(options.recordHostKey).not.toHaveBeenCalled();
    expect(options.reconnect).not.toHaveBeenCalled();
  });

  it('says a removed host was removed', async () => {
    const { reviewer } = setUp();
    await expect(reviewer.review('gone')).rejects.toThrow('removed');
  });
});
