import { describe, expect, it } from 'vitest';
import { capturedLine, parseKnownHostsLine, sha256Fingerprint, type CapturedHostKey } from './hostKeyCapture';

// A published test key (not any machine's) and the fingerprint ssh-keygen -lf prints for it.
const KEY = 'AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl';
const captured = (overrides: Partial<CapturedHostKey> = {}): CapturedHostKey => ({
  host: 'example-host',
  port: 22,
  keyType: 'ssh-ed25519',
  fingerprint: sha256Fingerprint(KEY),
  knownHostsLine: `example-host ssh-ed25519 ${KEY}`,
  ...overrides,
});

describe('capturedLine', () => {
  it('returns the line of a capture whose key is the one on show', () => {
    expect(capturedLine(captured())).toEqual({ name: 'example-host', keyType: 'ssh-ed25519', publicKey: KEY });
  });

  it.each([
    ['another fingerprint', captured({ fingerprint: `SHA256:${'B'.repeat(43)}` })],
    ['another key type', captured({ keyType: 'ssh-rsa' })],
    ['a line with a marker', captured({ knownHostsLine: `@cert-authority example-host ssh-ed25519 ${KEY}` })],
    ['a pattern', captured({ knownHostsLine: `* ssh-ed25519 ${KEY}` })],
    ['a hashed name', captured({ knownHostsLine: `|1|c2FsdA==|aGFzaA== ssh-ed25519 ${KEY}` })],
  ])('refuses %s, so no capture can show one key and trust another', (_what, key) => {
    expect(() => capturedLine(key)).toThrow('does not match');
  });
});

describe('parseKnownHostsLine', () => {
  it('reads a plain line and nothing else', () => {
    expect(parseKnownHostsLine(`[example-host]:2222 ssh-ed25519 ${KEY}`)).toEqual({
      name: '[example-host]:2222',
      keyType: 'ssh-ed25519',
      publicKey: KEY,
    });
    expect(parseKnownHostsLine(`example-host ssh-ed25519 ${KEY} comment`)).toBeNull();
    expect(parseKnownHostsLine('# a comment')).toBeNull();
  });
});
