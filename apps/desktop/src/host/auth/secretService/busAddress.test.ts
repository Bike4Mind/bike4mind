import { describe, expect, it } from 'vitest';
import { parseSessionBusAddress, resolveSessionBus } from './busAddress';

describe('parseSessionBusAddress', () => {
  it.each([
    ['unix:path=/run/user/1000/bus', { kind: 'path', path: '/run/user/1000/bus' }],
    ['unix:path=/tmp/dbus-x,guid=0123456789abcdef0123456789abcdef', { kind: 'path', path: '/tmp/dbus-x' }],
    ['unix:abstract=/tmp/dbus-AbC,guid=00', { kind: 'abstract', name: '/tmp/dbus-AbC' }],
    ['unix:path=/run/user/1000/my%20bus', { kind: 'path', path: '/run/user/1000/my bus' }],
    ['tcp:host=localhost,port=1;unix:path=/b', { kind: 'path', path: '/b' }],
  ])('reads %s', (address, expected) => {
    expect(parseSessionBusAddress(address)).toEqual(expected);
  });

  it.each([
    'tcp:host=localhost,port=4000',
    'nonce-tcp:host=localhost,port=1,noncefile=/x',
    'launchd:env=DBUS_LAUNCHD_SESSION_BUS_SOCKET',
    'autolaunch:',
    'disabled:',
    'unix:tmpdir=/tmp',
    'unix:path=relative/bus',
    'unix:path=/a,abstract=/b',
    'unix:path=/a%2',
    'unix:path=/a%00b',
    'unix:path=',
    'garbage',
  ])('uses nothing for %s', address => {
    expect(parseSessionBusAddress(address)).toBeNull();
  });
});

describe('resolveSessionBus', () => {
  it('uses only the variable when it is set, without falling back', async () => {
    expect(await resolveSessionBus('tcp:host=x,port=1', 1000)).toBeNull();
    expect(await resolveSessionBus('unix:path=/x', 1000)).toEqual({ kind: 'path', path: '/x' });
  });

  it('finds no runtime-directory socket for a user that has none', async () => {
    expect(await resolveSessionBus(undefined, 2_000_000_000)).toBeNull();
  });
});
