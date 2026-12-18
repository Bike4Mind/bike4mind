import { randomBytes, randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { RelayTicketRequestSchema, RemoteHostPublicKeySchema, RemoteHostRegisterRequestSchema } from './remoteHost';

const HOST_ID = randomUUID();
const DEVICE_ID = randomUUID();

describe('RelayTicketRequestSchema', () => {
  it.each([
    { role: 'host', hostId: HOST_ID },
    { role: 'client', hostId: HOST_ID, deviceId: DEVICE_ID.toUpperCase() },
    { role: 'pair' },
    { role: 'pair', deviceId: DEVICE_ID },
  ])('accepts %o', request => {
    expect(RelayTicketRequestSchema.safeParse(request).success).toBe(true);
  });

  it.each([
    ['a host ticket naming a device', { role: 'host', hostId: HOST_ID, deviceId: DEVICE_ID }],
    ['a client ticket without a device', { role: 'client', hostId: HOST_ID }],
    ['a client ticket without a host', { role: 'client', deviceId: DEVICE_ID }],
    ['a pair ticket naming a host', { role: 'pair', hostId: HOST_ID }],
    ['an unknown role', { role: 'admin' }],
    ['a non-UUID id', { role: 'host', hostId: 'not-a-uuid' }],
    ['a caller-chosen subject', { role: 'pair', sub: 'someone-else' }],
  ])('refuses %s', (_label, request) => {
    expect(RelayTicketRequestSchema.safeParse(request).success).toBe(false);
  });
});

describe('RemoteHostRegisterRequestSchema', () => {
  const body = { name: 'Work laptop', platform: 'linux', hostVersion: '1.4.0', relayEnabled: false };

  it('accepts a registration with or without a key', () => {
    expect(RemoteHostRegisterRequestSchema.safeParse(body).success).toBe(true);
    const publicKey = randomBytes(32).toString('base64url');
    expect(RemoteHostRegisterRequestSchema.safeParse({ ...body, publicKey }).success).toBe(true);
  });

  it('refuses unknown fields, unknown platforms and blank names', () => {
    expect(RemoteHostRegisterRequestSchema.safeParse({ ...body, userId: 'x' }).success).toBe(false);
    expect(RemoteHostRegisterRequestSchema.safeParse({ ...body, platform: 'ios' }).success).toBe(false);
    expect(RemoteHostRegisterRequestSchema.safeParse({ ...body, name: '   ' }).success).toBe(false);
    expect(RemoteHostRegisterRequestSchema.safeParse({ ...body, name: 'Work\nlaptop' }).success).toBe(false);
    expect(RemoteHostRegisterRequestSchema.safeParse({ ...body, hostVersion: ' ' }).success).toBe(false);
  });
});

describe('RemoteHostPublicKeySchema', () => {
  it('accepts exactly 32 bytes of unpadded base64url', () => {
    for (let attempt = 0; attempt < 50; attempt++) {
      expect(RemoteHostPublicKeySchema.safeParse(randomBytes(32).toString('base64url')).success).toBe(true);
    }
    expect(RemoteHostPublicKeySchema.safeParse(randomBytes(31).toString('base64url')).success).toBe(false);
    expect(RemoteHostPublicKeySchema.safeParse(randomBytes(33).toString('base64url')).success).toBe(false);
    expect(RemoteHostPublicKeySchema.safeParse(`${randomBytes(32).toString('base64')}`).success).toBe(false);
  });
});
