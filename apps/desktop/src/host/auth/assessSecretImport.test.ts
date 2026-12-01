import { describe, expect, it } from 'vitest';
import { assessSecretImport } from './assessSecretImport';
import type { SecretProtection } from './hostSecretCipher';

const osKey: SecretProtection = { kind: 'os-key', backend: 'secret-service' };
const filesOnly: SecretProtection = { kind: 'file-permissions' };
const noServiceOnBus: SecretProtection = {
  kind: 'file-permissions',
  osKeyStore: { backend: 'secret-service', state: 'absent' },
};
const storeLocked: SecretProtection = {
  kind: 'file-permissions',
  osKeyStore: { backend: 'secret-service', state: 'locked' },
};

describe('assessSecretImport', () => {
  it.each(['gnome_libsecret', 'kwallet', 'kwallet5', 'kwallet6', 'basic_text'])(
    'accepts %s when the host holds an OS key',
    source => {
      expect(assessSecretImport(source, osKey)).toEqual({ ok: true });
    }
  );

  it("accepts the app's plaintext fallback into 0600 files, which is no weaker", () => {
    expect(assessSecretImport('basic_text', noServiceOnBus)).toEqual({ ok: true });
  });

  it.each([filesOnly, noServiceOnBus])('refuses a libsecret source into 0600 files as a downgrade', protection => {
    expect(assessSecretImport('gnome_libsecret', protection)).toEqual({ ok: false, reason: 'would-downgrade' });
  });

  it('refuses a KWallet 6 source when no Secret Service runs', () => {
    expect(assessSecretImport('kwallet6', noServiceOnBus)).toEqual({ ok: false, reason: 'would-downgrade' });
  });

  it.each(['kwallet', 'kwallet5'])('refuses Plasma 5 (%s), whose wallet serves no Secret Service, by name', source => {
    expect(assessSecretImport(source, noServiceOnBus)).toEqual({ ok: false, reason: 'kwallet-without-secret-service' });
  });

  it('treats a source backend it does not know as OS-backed', () => {
    expect(assessSecretImport('some_future_backend', filesOnly)).toEqual({ ok: false, reason: 'would-downgrade' });
  });

  it('asks for an unlock when the store is locked, rather than calling it a downgrade', () => {
    expect(assessSecretImport('gnome_libsecret', storeLocked)).toEqual({ ok: false, reason: 'secrets-locked' });
    expect(
      assessSecretImport('gnome_libsecret', { kind: 'unavailable', backend: 'secret-service', reason: 'locked' })
    ).toEqual({ ok: false, reason: 'secrets-locked' });
  });

  it.each(['kwallet', 'kwallet5'])('asks for an unlock when a locked Secret Service did answer (%s)', source => {
    expect(assessSecretImport(source, storeLocked)).toEqual({ ok: false, reason: 'secrets-locked' });
  });

  it.each(['store-missing', 'key-missing', 'store-error', 'reference-unreadable', 'unprotectable'] as const)(
    'refuses any import while secrets are unavailable (%s)',
    reason => {
      expect(assessSecretImport('basic_text', { kind: 'unavailable', backend: null, reason })).toEqual({
        ok: false,
        reason: 'secrets-unavailable',
      });
    }
  );
});
