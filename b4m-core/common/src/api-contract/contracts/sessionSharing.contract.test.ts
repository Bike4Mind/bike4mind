import { describe, expect, it } from 'vitest';
import {
  createSessionInviteContract,
  listSessionInvitesContract,
  revokeSessionInviteContract,
} from './sessionSharing.contract';
import { ApiKeyScope } from '../../types/entities/UserApiKeyTypes';
import { CreateSessionInviteRequestSchema, SessionInviteSchema } from '../../schemas/sessionSharingPublic';

const valid = (body: unknown) => CreateSessionInviteRequestSchema.safeParse(body).success;

describe('session sharing contracts', () => {
  it('pins operation ids, paths, verbs and scopes', () => {
    expect(
      [listSessionInvitesContract, createSessionInviteContract, revokeSessionInviteContract].map(c => [
        c.operationId,
        c.method,
        c.path,
        c.scopes,
      ])
    ).toEqual([
      [
        'listSessionInvites',
        'get',
        '/api/v1/sessions/{id}/invites',
        [ApiKeyScope.READ_NOTEBOOKS, ApiKeyScope.WRITE_NOTEBOOKS],
      ],
      ['createSessionInvite', 'post', '/api/v1/sessions/{id}/invites', [ApiKeyScope.WRITE_NOTEBOOKS]],
      ['revokeSessionInvite', 'delete', '/api/v1/sessions/{id}/invites/{invite_id}', [ApiKeyScope.WRITE_NOTEBOOKS]],
    ]);
  });

  it('accepts a link-only share with recipients omitted or empty', () => {
    expect(valid({ permissions: ['read'] })).toBe(true);
    expect(valid({ permissions: ['read'], recipients: [] })).toBe(true);
    expect(valid({ permissions: ['read', 'update'], recipients: ['teammate@example.com'] })).toBe(true);
  });

  it('rejects empty permissions, delete, bad recipients and unknown fields', () => {
    expect(valid({ permissions: [] })).toBe(false);
    expect(valid({ permissions: ['delete'] })).toBe(false);
    expect(valid({ permissions: ['read'], recipients: 'teammate@example.com' })).toBe(false);
    expect(valid({ permissions: ['read'], recipients: [''] })).toBe(false);
    expect(valid({ permissions: ['read'], expiresAt: '2030-01-01T00:00:00Z' })).toBe(false);
    expect(valid({ permissions: ['read'], expires_at: 'tomorrow' })).toBe(false);
    expect(valid({ permissions: ['read'], expires_at: '2030-01-01T00:00:00+02:00' })).toBe(true);
  });

  it('never puts the link or token on a listed invite', () => {
    const keys = Object.keys(SessionInviteSchema.shape);
    expect(keys).not.toContain('link');
    expect(keys).not.toContain('token');
    expect(keys).toContain('revoked_at');
  });
});
