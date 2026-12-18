import { describe, expect, it } from 'vitest';
import nodeRuntimeFile from '../../../../../node-runtime.json';
import {
  officialRemoteRuntimeUrl,
  parseRemoteRuntimePins,
  REMOTE_RUNTIME_KEYS,
  remoteRuntimeKeyOf,
  remoteRuntimePins,
  resolveRemoteRuntimeTarget,
} from './remoteRuntimePins';

const HASH = 'a'.repeat(64);
const pinFor = (version: string, key: (typeof REMOTE_RUNTIME_KEYS)[number]) => ({
  url: officialRemoteRuntimeUrl(version, key),
  sha256: HASH,
});
const fileWith = (overrides: Record<string, unknown> = {}) => ({
  version: '24.1.2',
  targets: { 'darwin-arm64': pinFor('24.1.2', 'darwin-arm64'), 'linux-x64': pinFor('24.1.2', 'linux-x64') },
  remoteOnlyTargets: { 'darwin-x64': pinFor('24.1.2', 'darwin-x64'), 'linux-arm64': pinFor('24.1.2', 'linux-arm64') },
  ...overrides,
});

describe('the committed pins', () => {
  it('pin all four remote targets at their official https tar.gz URLs', () => {
    expect(Object.keys(remoteRuntimePins.byKey).sort()).toEqual([...REMOTE_RUNTIME_KEYS].sort());
    for (const key of REMOTE_RUNTIME_KEYS) {
      const pin = remoteRuntimePins.byKey[key];
      expect(pin.url).toBe(`https://nodejs.org/dist/v${pin.nodeVersion}/node-v${pin.nodeVersion}-${key}.tar.gz`);
      expect(pin.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(pin.nodeVersion).toBe(nodeRuntimeFile.version);
    }
  });

  it('reuse the packaged pins for the targets Desktop also ships, so a hash lives in one place', () => {
    const shipped = nodeRuntimeFile.targets;
    expect(remoteRuntimePins.byKey['darwin-arm64'].sha256).toBe(shipped['darwin-arm64'].sha256);
    expect(remoteRuntimePins.byKey['linux-x64'].sha256).toBe(shipped['linux-x64'].sha256);
  });

  it('keep the remote-only targets out of the packaged section', () => {
    const packaged = Object.keys(nodeRuntimeFile.targets);
    for (const key of Object.keys(nodeRuntimeFile.remoteOnlyTargets)) expect(packaged).not.toContain(key);
  });
});

describe('parseRemoteRuntimePins', () => {
  it('reads a complete file', () => {
    const pins = parseRemoteRuntimePins(fileWith());
    expect(pins.nodeVersion).toBe('24.1.2');
    expect(pins.byKey['linux-arm64'].archiveName).toBe('node-v24.1.2-linux-arm64.tar.gz');
  });

  it('prefers nothing twice: a key found in neither section is an error', () => {
    const file = fileWith({ remoteOnlyTargets: { 'darwin-x64': pinFor('24.1.2', 'darwin-x64') } });
    expect(() => parseRemoteRuntimePins(file)).toThrow(/no remote runtime for linux-arm64/);
  });

  it.each([
    [
      'a URL on another host',
      { 'darwin-x64': { url: 'https://example.com/node.tar.gz', sha256: HASH } },
      /url must be/,
    ],
    [
      'an http URL',
      {
        'darwin-x64': { url: officialRemoteRuntimeUrl('24.1.2', 'darwin-x64').replace('https', 'http'), sha256: HASH },
      },
      /url must be/,
    ],
    [
      'an uppercase hash',
      { 'darwin-x64': { ...pinFor('24.1.2', 'darwin-x64'), sha256: 'A'.repeat(64) } },
      /lowercase hex SHA-256/,
    ],
    [
      'a short hash',
      { 'darwin-x64': { ...pinFor('24.1.2', 'darwin-x64'), sha256: 'a'.repeat(63) } },
      /lowercase hex SHA-256/,
    ],
  ])('refuses %s', (_name, remote, message) => {
    const file = fileWith({ remoteOnlyTargets: { ...fileWith().remoteOnlyTargets, ...remote } });
    expect(() => parseRemoteRuntimePins(file)).toThrow(message);
  });

  it('refuses a version that is not x.y.z', () => {
    expect(() => parseRemoteRuntimePins(fileWith({ version: 'v24' }))).toThrow(/not x.y.z/);
  });
});

describe('resolveRemoteRuntimeTarget', () => {
  it.each([
    ['Darwin', 'arm64', 'darwin-arm64'],
    ['Darwin', 'x86_64', 'darwin-x64'],
    ['Linux', 'x86_64', 'linux-x64'],
    ['Linux', 'amd64', 'linux-x64'],
    ['Linux', 'aarch64', 'linux-arm64'],
    ['linux', 'arm64', 'linux-arm64'],
    ['darwin', 'x64', 'darwin-x64'],
  ])('maps %s %s to %s', (os, arch, key) => {
    const target = resolveRemoteRuntimeTarget(os, arch);
    expect(target && remoteRuntimeKeyOf(target)).toBe(key);
  });

  it.each([
    ['Windows_NT', 'x86_64'],
    ['MINGW64_NT-10.0', 'x86_64'],
    ['FreeBSD', 'amd64'],
    ['Linux', 'armv7l'],
    ['Linux', 'riscv64'],
    ['Linux', 'i686'],
    ['Linux', '__proto__'],
    ['', ''],
  ])('refuses %s %s', (os, arch) => {
    expect(resolveRemoteRuntimeTarget(os, arch)).toBeNull();
  });
});
