import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type HeadlessHostAuth, VAULT_FILE_NAME } from '../auth/HeadlessHostAuth';
import { HOST_EXIT_CODES } from './exitCodes';
import { runSignOut } from './signOut';

const logger = () => ({ debug: vi.fn(), warn: vi.fn(), error: vi.fn() });

let directory: string;
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'b4m-sign-out-'));
});
afterEach(() => {
  rmSync(directory, { recursive: true, force: true });
});

function fakeAuth(signOut: () => Promise<void>) {
  const auth = { initialize: vi.fn(async () => undefined), signOut: vi.fn(signOut), dispose: vi.fn() };
  return { auth, createAuth: () => auth as unknown as HeadlessHostAuth };
}

describe('runSignOut', () => {
  it('succeeds with no stored sign-in', async () => {
    await expect(
      runSignOut({ dataDirectory: directory, version: '1.0.0', logger: logger(), auth: { secretKeyStore: null } })
    ).resolves.toBe(HOST_EXIT_CODES.ok);
  });

  it('signs out and releases the auth', async () => {
    const { auth, createAuth } = fakeAuth(async () => undefined);
    await expect(
      runSignOut({ dataDirectory: directory, version: '1.0.0', logger: logger(), createAuth })
    ).resolves.toBe(HOST_EXIT_CODES.ok);
    expect(auth.signOut).toHaveBeenCalledTimes(1);
    expect(auth.dispose).toHaveBeenCalledTimes(1);
  });

  it('gives up with failure and deletes the stored sign-in when signing out does not finish in time', async () => {
    const { auth, createAuth } = fakeAuth(() => new Promise(() => undefined));
    const log = logger();
    writeFileSync(join(directory, VAULT_FILE_NAME), '{}');
    await expect(
      runSignOut({ dataDirectory: directory, version: '1.0.0', logger: log, createAuth, timeoutMs: 10 })
    ).resolves.toBe(HOST_EXIT_CODES.failure);
    expect(log.warn).toHaveBeenCalledWith('signing out did not finish in time; deleting the stored sign-in');
    expect(existsSync(join(directory, VAULT_FILE_NAME))).toBe(false);
    expect(auth.dispose).toHaveBeenCalledTimes(1);
  });

  it('deletes the stored sign-in when signing out throws', async () => {
    const { auth, createAuth } = fakeAuth(async () => {
      throw new Error('vault unreadable');
    });
    writeFileSync(join(directory, VAULT_FILE_NAME), '{}');
    await expect(
      runSignOut({ dataDirectory: directory, version: '1.0.0', logger: logger(), createAuth })
    ).resolves.toBe(HOST_EXIT_CODES.failure);
    expect(existsSync(join(directory, VAULT_FILE_NAME))).toBe(false);
    expect(auth.dispose).toHaveBeenCalledTimes(1);
  });
});
