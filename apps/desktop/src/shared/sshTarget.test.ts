import { describe, expect, it } from 'vitest';
import {
  formatSshTarget,
  isIpv6,
  manualSshTargetSchema,
  parseSshTargetInput,
  sshTargetCommand,
  sshTargetDestination,
  type ManualSshTarget,
  type SshTargetInputError,
} from './sshTarget';

describe('parseSshTargetInput', () => {
  it.each<[string, ManualSshTarget]>([
    ['example-host', { host: 'example-host', user: null, port: null }],
    ['Example-Host.local', { host: 'example-host.local', user: null, port: null }],
    ['  example-host\n', { host: 'example-host', user: null, port: null }],
    ['dev@example-host', { host: 'example-host', user: 'dev', port: null }],
    ['dev.user_1@example-host:2222', { host: 'example-host', user: 'dev.user_1', port: 2222 }],
    ['example-host:22', { host: 'example-host', user: null, port: 22 }],
    ['192.0.2.10', { host: '192.0.2.10', user: null, port: null }],
    ['dev@192.0.2.10:65535', { host: '192.0.2.10', user: 'dev', port: 65535 }],
    ['[2001:db8::1]', { host: '2001:db8::1', user: null, port: null }],
    ['dev@[2001:DB8::1]:2222', { host: '2001:db8::1', user: 'dev', port: 2222 }],
    ['[::ffff:192.0.2.1]', { host: '::ffff:c000:201', user: null, port: null }],
    ['[2001:0DB8:0:0::1]', { host: '2001:db8::1', user: null, port: null }],
    ['ssh://dev@example-host:2222', { host: 'example-host', user: 'dev', port: 2222 }],
    ['SSH://example-host/', { host: 'example-host', user: null, port: null }],
    ['ssh://[2001:db8::1]:2200', { host: '2001:db8::1', user: null, port: 2200 }],
  ])('accepts %j', (input, target) => {
    expect(parseSshTargetInput(input)).toEqual({ ok: true, target });
  });

  it.each<[string, SshTargetInputError]>([
    ['', 'empty'],
    ['   ', 'empty'],
    ['ssh://', 'empty'],
    ['a'.repeat(400), 'tooLong'],
    ['example\u0000host', 'controlCharacter'],
    ['example-host\u001b[0m', 'controlCharacter'],
    ['example host', 'whitespace'],
    ['example-host\tfoo', 'whitespace'],
    // Option injection: anything ssh could read as a flag.
    ['-oProxyCommand=touch', 'leadingDash'],
    ['-p', 'leadingDash'],
    ['ssh://-oProxyCommand=x', 'leadingDash'],
    ['-dev@example-host', 'leadingDash'],
    ['dev@-example-host', 'leadingDash'],
    // Shell metacharacters.
    ['example-host;reboot', 'shellCharacter'],
    ['example-host&&id', 'shellCharacter'],
    ['example-host|id', 'shellCharacter'],
    ['$(id)@example-host', 'shellCharacter'],
    ['`id`', 'shellCharacter'],
    ['example-host>out', 'shellCharacter'],
    ["dev'@example-host", 'shellCharacter'],
    ['example-*', 'shellCharacter'],
    ['~dev@example-host', 'shellCharacter'],
    ['example-host%h', 'shellCharacter'],
    ['dev@example-host\\', 'shellCharacter'],
    ['http://example-host', 'unsupportedScheme'],
    ['ssh://example-host/home', 'path'],
    ['example-host/x', 'path'],
    ['a@b@example-host', 'multipleAt'],
    ['@example-host', 'invalidUser'],
    ['.dev@example-host', 'invalidUser'],
    ['2001:db8::1', 'unbracketedIpv6'],
    ['[2001:db8::1', 'invalidIpv6'],
    ['[example-host]', 'invalidIpv6'],
    ['[2001:db8::1]x', 'invalidIpv6'],
    ['[fe80::1%en0]', 'shellCharacter'],
    ['example-host:0', 'invalidPort'],
    ['example-host:65536', 'invalidPort'],
    ['example-host:022', 'invalidPort'],
    ['example-host:', 'invalidPort'],
    ['example-host:ssh', 'invalidPort'],
    ['example_host', 'invalidHost'],
    ['example-.host', 'invalidHost'],
    ['example..host', 'invalidHost'],
    ['example-host.', 'invalidHost'],
    ['999.0.0.1', 'invalidHost'],
    ['dev@', 'invalidHost'],
    [`${'a'.repeat(64)}.example`, 'invalidHost'],
  ])('refuses %j as %s', (input, error) => {
    expect(parseSshTargetInput(input)).toEqual({ ok: false, error });
  });
});

describe('isIpv6', () => {
  it.each(['::', '::1', '2001:db8::', '1:2:3:4:5:6:7:8', '1:2:3:4:5:6:192.0.2.1', '::ffff:192.0.2.1'])(
    'accepts %s',
    a => expect(isIpv6(a)).toBe(true)
  );
  it.each([
    '1:2:3:4:5:6:7:8:9',
    '1::2::3',
    '12345::',
    ':1',
    'g::1',
    '1.2.3.4',
    '::ffff:256.0.0.1',
    '1:2:3:4:5:6:7:1.2.3.4',
  ])('refuses %s', a => expect(isIpv6(a)).toBe(false));
});

describe('manualSshTargetSchema', () => {
  it('re-checks every field and refuses extras', () => {
    expect(manualSshTargetSchema.safeParse({ host: 'example-host', user: null, port: null }).success).toBe(true);
    expect(manualSshTargetSchema.safeParse({ host: '-oProxyCommand=x', user: null, port: null }).success).toBe(false);
    expect(manualSshTargetSchema.safeParse({ host: 'example-host', user: '-l', port: null }).success).toBe(false);
    expect(manualSshTargetSchema.safeParse({ host: 'example-host', user: null, port: 70000 }).success).toBe(false);
    expect(
      manualSshTargetSchema.safeParse({ host: 'example-host', user: null, port: null, password: 'x' }).success
    ).toBe(false);
  });

  it('accepts only the spelling the parser produces, so a stored host always round-trips', () => {
    expect(manualSshTargetSchema.safeParse({ host: '2001:db8::1', user: null, port: null }).success).toBe(true);
    expect(manualSshTargetSchema.safeParse({ host: '2001:DB8::1', user: null, port: null }).success).toBe(false);
    expect(manualSshTargetSchema.safeParse({ host: '2001:0db8::1', user: null, port: null }).success).toBe(false);
    expect(manualSshTargetSchema.safeParse({ host: 'Example-Host', user: null, port: null }).success).toBe(false);
  });
});

describe('formatting', () => {
  it.each<[ManualSshTarget, string, string, string]>([
    [{ host: 'example-host', user: null, port: null }, 'example-host', 'example-host', 'ssh example-host'],
    [{ host: 'example-host', user: 'dev', port: null }, 'dev@example-host', 'dev@example-host', 'ssh dev@example-host'],
    [
      { host: 'example-host', user: 'dev', port: 2222 },
      'dev@example-host:2222',
      'ssh://dev@example-host:2222',
      'ssh -p 2222 dev@example-host',
    ],
    [
      { host: '2001:db8::1', user: null, port: 22 },
      '[2001:db8::1]:22',
      'ssh://[2001:db8::1]:22',
      'ssh -p 22 2001:db8::1',
    ],
    [
      { host: '2001:db8::1', user: 'dev', port: null },
      'dev@[2001:db8::1]',
      'ssh://dev@[2001:db8::1]',
      'ssh dev@2001:db8::1',
    ],
  ])('%j', (target, label, destination, command) => {
    expect(formatSshTarget(target)).toBe(label);
    expect(sshTargetDestination(target)).toBe(destination);
    expect(sshTargetCommand(target)).toBe(command);
  });

  it.each<ManualSshTarget>([
    { host: '2001:db8::1', user: 'dev', port: 2222 },
    { host: '2001:db8::1', user: null, port: null },
    { host: 'example-host', user: 'dev', port: null },
    { host: '192.0.2.10', user: null, port: 2222 },
  ])('round-trips %j through the parser as a destination', target => {
    expect(parseSshTargetInput(sshTargetDestination(target))).toEqual({ ok: true, target });
  });
});
