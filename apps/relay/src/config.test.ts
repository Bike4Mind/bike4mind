import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { loadConfig, parsePublicKeys } from './config.ts';

const pem = (curve = 'prime256v1') =>
  generateKeyPairSync('ec', { namedCurve: curve }).publicKey.export({ type: 'spki', format: 'pem' }).toString();

describe('loadConfig', () => {
  it('reads required values and applies defaults', () => {
    const config = loadConfig({ RELAY_ENV: 'https://env.example.test', RELAY_TICKET_PUBLIC_KEYS: pem() });
    expect(config).toMatchObject({ env: 'https://env.example.test', port: 8080, bindHost: '0.0.0.0' });
    expect(config.publicKeys).toHaveLength(1);
    expect(config.maxConnections).toBeUndefined();
  });

  it('names the missing fields without echoing any value', () => {
    expect(() => loadConfig({ RELAY_PORT: 'not-a-port' })).toThrow(
      'invalid relay configuration: RELAY_ENV, RELAY_TICKET_PUBLIC_KEYS, RELAY_PORT'
    );
  });

  it('reads the not-configured sentinel as no keys, so the relay starts and refuses every connection', () => {
    const config = loadConfig({ RELAY_ENV: 'staging', RELAY_TICKET_PUBLIC_KEYS: 'not-configured' });
    expect(config.publicKeys).toEqual([]);
  });

  it('reads several keys, including PEM with escaped newlines', () => {
    const escaped = pem().replace(/\n/g, '\\n');
    expect(parsePublicKeys(`${pem()}\n${escaped}`)).toHaveLength(2);
  });

  it('refuses a value with no PEM block, a private key, or a key on another curve', () => {
    expect(() => parsePublicKeys('nothing here')).toThrow(/no PEM/);
    const privatePem = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
      .privateKey.export({ type: 'pkcs8', format: 'pem' })
      .toString();
    expect(() => parsePublicKeys(privatePem)).toThrow(/no PEM/);
    expect(() => parsePublicKeys(pem('secp384r1'))).toThrow(/P-256/);
  });
});
