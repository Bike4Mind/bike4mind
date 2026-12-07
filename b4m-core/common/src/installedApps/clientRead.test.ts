import { describe, expect, it } from 'vitest';
import { isInstalledAppRunnable, readInstalledAppForClient, readInstalledAppListForClient } from './clientRead';

const HASH = `sha256:${'a'.repeat(64)}`;
const USER_ID = '507f1f77bcf86cd799439011';
const NOW = '2026-12-02T10:00:00.000Z';

const record = {
  app_id: 'pomodoro',
  owner_id: USER_ID,
  organization_id: null,
  artifact_id: '664f1c2b9a1e4d0012ab34cd',
  artifact_version: 3,
  bundle_hash: HASH,
  name: 'Pomodoro',
  grants: [
    {
      capability: { kind: 'tray' },
      granted_at: NOW,
      granted_by: { kind: 'user', user_id: USER_ID },
      bundle_hash: HASH,
    },
  ],
  declined: [],
  status: { state: 'active' },
  created_at: NOW,
  updated_at: NOW,
};

const withGrant = (capability: unknown) => ({
  ...record,
  grants: [{ ...record.grants[0], capability }],
});

describe('readInstalledAppForClient', () => {
  it('reads a record it fully understands as supported and runnable when active', () => {
    const app = readInstalledAppForClient(record);
    expect(app).toMatchObject({ compatibility: 'supported', record: { app_id: 'pomodoro' } });
    expect(isInstalledAppRunnable(app)).toBe(true);
  });

  it('treats a supported but disabled install as not runnable', () => {
    const disabled = {
      ...record,
      status: { state: 'disabled', reason: 'organization_setting', disabled_at: NOW, disabled_by: { kind: 'system' } },
    };
    expect(isInstalledAppRunnable(readInstalledAppForClient(disabled))).toBe(false);
  });

  it('keeps an install with an unknown capability as unsupported, never as granted or runnable', () => {
    const app = readInstalledAppForClient(withGrant({ kind: 'camera' }));
    expect(app).toEqual({
      compatibility: 'unsupported',
      app_id: 'pomodoro',
      name: 'Pomodoro',
      state: 'active',
      issues: [expect.stringMatching(/^grants\.0\.capability\.kind: /)],
    });
    expect(isInstalledAppRunnable(app)).toBe(false);
  });

  it('keeps a revoked state with an unknown reason, so the client still removes the app', () => {
    const revoked = {
      ...record,
      status: { state: 'revoked', reason: 'quarantine', revoked_at: NOW, revoked_by: { kind: 'system' } },
    };
    expect(readInstalledAppForClient(revoked)).toMatchObject({ compatibility: 'unsupported', state: 'revoked' });
  });

  it('reports an unknown status as unknown, never as active', () => {
    const app = readInstalledAppForClient({ ...record, status: { state: 'archived' } });
    expect(app).toMatchObject({ compatibility: 'unsupported', state: 'unknown' });
    expect(isInstalledAppRunnable(app)).toBe(false);
  });

  it('survives input that is not a record at all', () => {
    expect(readInstalledAppForClient('nope')).toMatchObject({
      compatibility: 'unsupported',
      app_id: null,
      name: null,
      state: 'unknown',
    });
  });
});

describe('readInstalledAppListForClient', () => {
  it('reads each record on its own, so one newer record does not hide the rest', () => {
    const page = readInstalledAppListForClient({
      data: [record, withGrant({ kind: 'camera' }), { ...record, app_id: 'timer' }],
      next_cursor: 'abc',
    });
    expect(page.data.map(app => app.compatibility)).toEqual(['supported', 'unsupported', 'supported']);
    expect(page.next_cursor).toBe('abc');
  });

  it('throws on a malformed page envelope', () => {
    expect(() => readInstalledAppListForClient({ items: [] })).toThrow();
    expect(() => readInstalledAppListForClient({ data: [] })).toThrow();
  });
});
