import { describe, expect, it } from 'vitest';
import {
  activateScript,
  installScript,
  launcherScript,
  pruneScript,
  uninstallScript,
  type InstallScriptInput,
} from './remoteScripts';
import { runtimeInstallScript, type RuntimeInstallScriptInput } from './runtimeInstallScript';

const input = (overrides: Partial<InstallScriptInput> = {}): InstallScriptInput => ({
  version: '1.2.3',
  sha256: 'a'.repeat(64),
  nodeVersion: '24.11.1',
  token: '0123456789abcdef',
  payloadLines: ['SGVsbG8='],
  ...overrides,
});

describe('installScript', () => {
  it('places only the checked values, and runs on the pinned runtime', () => {
    const script = installScript(input());
    expect(script).toContain("V='1.2.3'");
    expect(script).toContain('NODE="$HOME/.b4m/host/runtime/24.11.1/bin/node"');
    expect(script).toContain(`SHA='${'a'.repeat(64)}'`);
    expect(script).toContain("TOKEN='0123456789abcdef'");
    expect(script).toContain('fail runtimeMissing');
  });

  it.each<[string, Partial<InstallScriptInput>]>([
    ['a version that is not one', { version: "1.0.0'; rm -rf ~; '" }],
    ['a runtime version that is not one', { nodeVersion: '24.1.0"; rm -rf ~; "' }],
    ['a runtime version with a path in it', { nodeVersion: '../24.1.0' }],
    ['a sha256 that is not hex', { sha256: 'z'.repeat(64) }],
    ['a short token', { token: 'abc' }],
    ['a payload line that is not base64', { payloadLines: ['B4M_PAYLOAD_END\nrm -rf ~'] }],
    ['a payload line that is too long', { payloadLines: ['A'.repeat(77)] }],
    ['a negative lock wait', { lockWaitSeconds: -1 }],
  ])('refuses %s', (_name, overrides) => {
    expect(() => installScript(input(overrides))).toThrow();
  });
});

describe('activateScript', () => {
  const locked = { version: '1.2.3', nodeVersion: '24.11.1', token: '0123456789abcdef' };

  it('switches the launcher without uploading anything', () => {
    const script = activateScript(locked);
    expect(script).toContain("V='1.2.3'");
    expect(script).not.toContain('B4M_PAYLOAD_END');
    expect(script).toContain('phase activating');
  });

  it('refuses a version that is not one', () => {
    expect(() => activateScript({ ...locked, version: '1.2.3.tmp' })).toThrow();
  });
});

describe('pruneScript', () => {
  const locked = { version: '1.2.3', nodeVersion: '24.11.1', token: '0123456789abcdef' };

  it("keeps the named version and runtime and the running daemon's, without switching the launcher", () => {
    const script = pruneScript(locked);
    expect(script).toContain("V='1.2.3'");
    expect(script).toContain("NV='24.11.1'");
    expect(script).toContain('if [ "$name" = "$V" ] || [ "$name" = "$running" ]; then continue; fi');
    expect(script).toContain('if [ "$name" = "$NV" ] || [ "$name" = "$daemon_runtime" ]; then continue; fi');
    expect(script).toContain(`grep -Fqx 'node="$HOME/.b4m/host/runtime/24.11.1/bin/node"' "$H/bin/b4m-host"`);
    expect(script).not.toContain('phase activating');
    expect(script).not.toContain('B4M_PAYLOAD_END');
  });

  it.each<[string, Partial<typeof locked>]>([
    ['a version that is not one', { version: '1.2.3.tmp' }],
    ['a runtime version that is not one', { nodeVersion: "24.1.0'; rm -rf ~; '" }],
    ['a short token', { token: 'abc' }],
  ])('refuses %s', (_name, overrides) => {
    expect(() => pruneScript({ ...locked, ...overrides })).toThrow();
  });
});

describe('uninstallScript', () => {
  it('takes the lock with the checked token and needs no version or Node.js', () => {
    const script = uninstallScript({ token: '0123456789abcdef' });
    expect(script).toContain("TOKEN='0123456789abcdef'");
    expect(script).not.toMatch(/^(V|NODE)=/m);
    expect(script).not.toContain('mkdir -p');
    expect(script).toContain('phase removed');
  });

  it.each([
    ['a short token', { token: 'abc' }],
    ['a negative lock wait', { token: '0123456789abcdef', lockWaitSeconds: -1 }],
  ])('refuses %s', (_name, input) => {
    expect(() => uninstallScript(input)).toThrow();
  });
});

describe('installScript activate option', () => {
  it('leaves the launcher alone when told not to activate', () => {
    expect(installScript(input({ activate: false }))).not.toContain('phase activating');
    expect(installScript(input())).toContain('phase activating');
  });
});

describe('launcherScript', () => {
  it('runs the named build on the pinned runtime, never a node from PATH', () => {
    const launcher = launcherScript('1.2.3', '24.11.1');
    expect(launcher).toContain('\nnode="$HOME/.b4m/host/runtime/24.11.1/bin/node"\n');
    expect(launcher).toContain('exec "$node" "$HOME/.b4m/host/versions/"\'1.2.3\'"/b4m-host.cjs" "$@"');
  });

  it('refuses a runtime version that is not one', () => {
    expect(() => launcherScript('1.2.3', '24.11')).toThrow();
  });
});

describe('runtimeInstallScript', () => {
  const runtime = (overrides: Partial<RuntimeInstallScriptInput> = {}): RuntimeInstallScriptInput => ({
    nodeVersion: '24.11.1',
    archiveDirectory: 'node-v24.11.1-linux-x64',
    sha256: 'b'.repeat(64),
    token: '0123456789abcdef',
    ...overrides,
  });

  it('places only the checked values and ends on the line the payload follows', () => {
    const script = runtimeInstallScript(runtime());
    expect(script).toContain("NV='24.11.1'");
    expect(script).toContain("DIR='node-v24.11.1-linux-x64'");
    expect(script).toContain(`SHA='${'b'.repeat(64)}'`);
    expect(script).toContain('NAME="$NV.0123456789abcdef-$(date +%s)"');
    expect(script.endsWith('\nmain; exit\n')).toBe(true);
  });

  it.each<[string, Partial<RuntimeInstallScriptInput>]>([
    ['a runtime version that is not one', { nodeVersion: "24.1.0'; rm -rf ~; '" }],
    ['another archive', { archiveDirectory: 'node-v24.11.1-linux-x64/../../x' }],
    ['a musl archive', { archiveDirectory: 'node-v24.11.1-linux-x64-musl' }],
    ['another version of the archive', { archiveDirectory: 'node-v24.10.0-linux-x64' }],
    ['a sha256 that is not hex', { sha256: 'z'.repeat(64) }],
    ['a short token', { token: 'abc' }],
  ])('refuses %s', (_name, overrides) => {
    expect(() => runtimeInstallScript(runtime(overrides))).toThrow();
  });
});
