import { describe, expect, it, vi } from 'vitest';
import { LOCAL_HOST_ID } from '../ConnectionManager';

vi.mock('electron', () => ({ ipcMain: { handle: () => undefined } }));
vi.mock('../../windows', () => ({ appWindows: () => [] }));

const { uninstallRequest } = await import('./registerSshHosts');

describe('uninstallRequest', () => {
  it('accepts a remote host with its force option', () => {
    expect(uninstallRequest('devbox', { force: true })).toEqual({ hostId: 'devbox', force: true });
  });

  it('rejects the local host', () => {
    expect(() => uninstallRequest(LOCAL_HOST_ID, { force: false })).toThrow(/cannot be uninstalled/);
  });

  it('rejects malformed options', () => {
    expect(() => uninstallRequest('devbox', { force: 'yes' })).toThrow();
    expect(() => uninstallRequest('devbox', { force: false, extra: 1 })).toThrow();
    expect(() => uninstallRequest('', { force: false })).toThrow();
  });
});
