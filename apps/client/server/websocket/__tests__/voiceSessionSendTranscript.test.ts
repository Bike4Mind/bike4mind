import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';

const mocks = vi.hoisted(() => ({
  connectionFindOne: vi.fn(),
  sessionFindOne: vi.fn(),
  userFindById: vi.fn(),
  upsertVoiceTranscriptTurn: vi.fn(),
  recordVoiceActivity: vi.fn(),
  ofType: vi.fn(),
  accessibleBy: vi.fn(),
  findRoles: vi.fn(),
}));

vi.mock('@bike4mind/database', () => ({
  Connection: { findOne: mocks.connectionFindOne },
  questRepository: { upsertVoiceTranscriptTurn: mocks.upsertVoiceTranscriptTurn },
  sessionRepository: { recordVoiceActivity: mocks.recordVoiceActivity },
  userRepository: { findById: mocks.userFindById },
  adminRoleRepository: { findByIds: mocks.findRoles },
}));
vi.mock('@bike4mind/database/models/auth/UserModel', () => ({
  userRepository: { findById: mocks.userFindById },
}));
vi.mock('@bike4mind/database/models/infra/admin/AdminRoleModel', () => ({
  adminRoleRepository: { findByIds: mocks.findRoles },
}));

vi.mock('@bike4mind/database/auth', () => ({
  Session: { findOne: mocks.sessionFindOne },
}));

vi.mock('@casl/mongoose', () => ({
  accessibleBy: (...args: unknown[]) => {
    mocks.accessibleBy(...args);
    return { ofType: mocks.ofType };
  },
}));

vi.mock('@bike4mind/server-utils/auth/ability', () => ({ default: vi.fn(() => ({})) }));

vi.mock('@bike4mind/server-utils/utils/errors', () => ({
  NotFoundError: class NotFoundError extends Error {},
}));

vi.mock('@bike4mind/server-utils/websocket/utils', () => ({
  withWebSocketContext: vi.fn(
    (handler: (event: unknown, context: unknown, logger: unknown) => Promise<unknown>) => handler
  ),
}));

import { Permission, hasAdminPermission } from '@bike4mind/common';
import ability from '@bike4mind/server-utils/auth/ability';
const mockRecordUserActivity = vi.hoisted(() => vi.fn());
vi.mock('@server/users/recordUserActivity', () => ({ recordUserActivity: mockRecordUserActivity }));

import { func } from '../voiceSessionSendTranscript';

/**
 * The transcript write is the one Connection-only handler that both authorizes a WRITE and picks
 * the row it writes, so its two gaps are covered here: read-accessibility standing in for update
 * permission, and a socket's key scope never being consulted at all.
 */
describe('voiceSessionSendTranscript authorization', () => {
  const event = {
    requestContext: { connectionId: 'conn-1' },
    body: JSON.stringify({
      action: 'voice_session_send_transcript',
      userId: 'user-1',
      sessionId: 'session-1',
      transcript: 'hello there',
      type: 'input',
      conversationItemId: 'item-1',
    }),
  };
  const logger = { info: vi.fn(), error: vi.fn(), warn: vi.fn() };

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.connectionFindOne.mockResolvedValue({ connectionId: 'conn-1', userId: 'user-1' });
    mocks.userFindById.mockResolvedValue({ id: 'user-1' });
    mocks.ofType.mockReturnValue({ scopeMarker: 'update-scope' });
    mocks.sessionFindOne.mockResolvedValue({ _id: 'session-1', userId: 'user-1', voiceBilledCredits: 0 });
    mocks.upsertVoiceTranscriptTurn.mockResolvedValue({});
    mocks.recordVoiceActivity.mockResolvedValue(true);
  });

  const run = () => func(event as never, {} as never, logger as never);

  it("stamps the user active for their own speech, but not for the assistant's side of the call", async () => {
    await run();
    expect(mockRecordUserActivity).toHaveBeenCalledWith('user-1', logger);

    mockRecordUserActivity.mockClear();
    const output = { ...event, body: JSON.stringify({ ...JSON.parse(event.body), type: 'response' }) };
    await func(output as never, {} as never, logger as never);
    expect(mockRecordUserActivity).not.toHaveBeenCalled();
  });

  it('does not stamp a caller who cannot write to the session', async () => {
    mocks.sessionFindOne.mockResolvedValue(null);

    await run();

    expect(mockRecordUserActivity).not.toHaveBeenCalled();
  });

  it('gates the write on update permission, not read accessibility', async () => {
    await run();

    expect(mocks.accessibleBy).toHaveBeenCalledWith(expect.anything(), Permission.update);
    expect(mocks.sessionFindOne).toHaveBeenCalledWith({ _id: 'session-1', scopeMarker: 'update-scope' });
  });

  it('binds the upsert to the caller so it cannot land on another user turn', async () => {
    await run();

    expect(mocks.upsertVoiceTranscriptTurn).toHaveBeenCalledWith(
      'session-1',
      'item-1',
      'user-1',
      expect.objectContaining({ prompt: 'hello there', type: 'voice_transcript' })
    );
  });

  it('records the frame as server-seen activity on the call', async () => {
    await run();

    expect(mocks.recordVoiceActivity).toHaveBeenCalledWith('session-1', expect.any(Date), null, {
      realtimeOnly: true,
    });
  });

  it("does not mark the owner's hold from a write-sharee's frame", async () => {
    mocks.sessionFindOne.mockResolvedValue({ _id: 'session-1', userId: 'notebook-owner', voiceBilledCredits: 0 });

    await run();

    expect(mocks.upsertVoiceTranscriptTurn).toHaveBeenCalled();
    expect(mocks.recordVoiceActivity).not.toHaveBeenCalled();
  });

  it("does not mark the owner's ElevenLabs hold, which carries no realtime marker", async () => {
    mocks.sessionFindOne.mockResolvedValue({ _id: 'session-1', userId: 'user-1' });

    await run();

    expect(mocks.recordVoiceActivity).not.toHaveBeenCalled();
  });

  it('still delivers the frame when recording the activity fails', async () => {
    mocks.recordVoiceActivity.mockRejectedValue(new Error('db blip'));

    expect(await run()).toEqual({ statusCode: 200 });
    expect(mocks.upsertVoiceTranscriptTurn).toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('voice activity'), expect.anything());
  });

  it('writes nothing when the session is readable but not writable by the caller', async () => {
    // A sharee holding only [read, share] falls out of the accessibleBy(update) filter.
    mocks.sessionFindOne.mockResolvedValue(null);

    expect(await run()).toEqual({ statusCode: 200 });
    expect(mocks.upsertVoiceTranscriptTurn).not.toHaveBeenCalled();
    expect(mocks.recordVoiceActivity).not.toHaveBeenCalled();
  });

  it('writes nothing when the socket was opened with a bridge-only key', async () => {
    mocks.connectionFindOne.mockResolvedValue({
      connectionId: 'conn-1',
      userId: 'user-1',
      scopes: ['cc-bridge:connect'],
    });

    expect(await run()).toEqual({ statusCode: 200 });
    expect(mocks.sessionFindOne).not.toHaveBeenCalled();
    expect(mocks.upsertVoiceTranscriptTurn).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('ai:chat'), expect.anything());
  });

  it('writes nothing when the frame claims a different user than the socket owner', async () => {
    mocks.connectionFindOne.mockResolvedValue({ connectionId: 'conn-1', userId: 'someone-else' });

    expect(await run()).toEqual({ statusCode: 200 });
    expect(mocks.upsertVoiceTranscriptTurn as Mock).not.toHaveBeenCalled();
  });
});

describe('voiceSessionSendTranscript role-held admin permissions', () => {
  const ROLE_ID = 'a'.repeat(24);
  const DELETED_ROLE_ID = 'c'.repeat(24);
  const event = {
    requestContext: { connectionId: 'conn-1' },
    body: JSON.stringify({
      action: 'voice_session_send_transcript',
      userId: 'user-1',
      sessionId: 'session-1',
      transcript: 'hello there',
      type: 'input',
      conversationItemId: 'item-1',
    }),
  };
  const logger = { info: vi.fn(), error: vi.fn(), warn: vi.fn() };
  const run = () => func(event as never, {} as never, logger as never);
  const abilityUser = () => vi.mocked(ability).mock.calls.at(-1)?.[0] as never;

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.connectionFindOne.mockResolvedValue({ connectionId: 'conn-1', userId: 'user-1' });
    mocks.ofType.mockReturnValue({ scopeMarker: 'update-scope' });
    mocks.sessionFindOne.mockResolvedValue({ _id: 'session-1', userId: 'user-1', voiceBilledCredits: 0 });
    mocks.upsertVoiceTranscriptTurn.mockResolvedValue({});
    mocks.recordVoiceActivity.mockResolvedValue(true);
    mocks.findRoles.mockResolvedValue([{ permissions: ['settings:manage'] }]);
  });

  it('builds the ability from a user whose only grant comes from a role', async () => {
    mocks.userFindById.mockResolvedValue({ id: 'user-1', adminRoleIds: [ROLE_ID] });

    await run();

    expect(mocks.findRoles).toHaveBeenCalledWith([ROLE_ID]);
    expect(hasAdminPermission(abilityUser(), 'settings:manage')).toBe(true);
  });

  it('refuses the permission on the next call once the role is removed', async () => {
    mocks.userFindById.mockResolvedValueOnce({ id: 'user-1', adminRoleIds: [ROLE_ID] });
    await run();
    expect(hasAdminPermission(abilityUser(), 'settings:manage')).toBe(true);

    mocks.userFindById.mockResolvedValueOnce({ id: 'user-1', adminRoleIds: [] });
    await run();
    expect(hasAdminPermission(abilityUser(), 'settings:manage')).toBe(false);
  });

  it('grants nothing for a deleted or malformed role id', async () => {
    mocks.findRoles.mockResolvedValue([]);
    mocks.userFindById.mockResolvedValue({ id: 'user-1', adminRoleIds: [DELETED_ROLE_ID, 'not-an-id'] });

    await run();

    expect(mocks.findRoles).toHaveBeenCalledWith([DELETED_ROLE_ID]);
    expect(hasAdminPermission(abilityUser(), 'settings:manage')).toBe(false);
  });

  it('writes nothing when the role lookup throws', async () => {
    mocks.userFindById.mockResolvedValue({ id: 'user-1', adminRoleIds: [ROLE_ID] });
    mocks.findRoles.mockRejectedValue(new Error('db down'));

    await expect(run()).rejects.toThrow('db down');
    expect(ability).not.toHaveBeenCalled();
    expect(mocks.upsertVoiceTranscriptTurn).not.toHaveBeenCalled();
  });
});
