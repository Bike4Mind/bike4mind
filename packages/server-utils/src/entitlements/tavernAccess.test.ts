import { beforeEach, describe, expect, it, vi } from 'vitest';

const { getUserEntitlements, getRequestEntitlements } = vi.hoisted(() => ({
  getUserEntitlements: vi.fn(),
  getRequestEntitlements: vi.fn(),
}));
vi.mock('./index', () => ({ getUserEntitlements, getRequestEntitlements }));

import type { EntitlementRequest } from './index';
import { assertTavernProductAccess, userCanAccessTavern } from './tavernAccess';

const req = (user?: Record<string, unknown>) => ({ user }) as unknown as EntitlementRequest;

beforeEach(() => {
  vi.clearAllMocks();
  getUserEntitlements.mockResolvedValue([]);
  getRequestEntitlements.mockResolvedValue([]);
});

describe('Tavern access', () => {
  it.each([
    ['an admin', { id: 'u1', isAdmin: true, tags: [] }],
    ['a developer', { id: 'u1', tags: ['developer'] }],
    ['a tavern tag holder', { id: 'u1', tags: ['Tavern'] }],
  ])('admits %s without reading entitlements', async (_who, user) => {
    await expect(assertTavernProductAccess(req(user))).resolves.toBeUndefined();
    expect(await userCanAccessTavern(user)).toBe(true);
    expect(getRequestEntitlements).not.toHaveBeenCalled();
    expect(getUserEntitlements).not.toHaveBeenCalled();
  });

  it('admits an untagged user who holds tavern:pro', async () => {
    getRequestEntitlements.mockResolvedValue(['tavern:pro']);
    getUserEntitlements.mockResolvedValue(['tavern:pro']);
    await expect(assertTavernProductAccess(req({ id: 'u1', tags: [] }))).resolves.toBeUndefined();
    expect(await userCanAccessTavern({ id: 'u1', tags: [] })).toBe(true);
  });

  it.each([[req({ id: 'u1', tags: ['customer'] })], [req(undefined)]])(
    'answers 403 to everyone else',
    async request => {
      getRequestEntitlements.mockResolvedValue(['other:pro']);
      await expect(assertTavernProductAccess(request)).rejects.toMatchObject({
        statusCode: 403,
        message: expect.stringMatching(/tavern access/i),
      });
      expect(await userCanAccessTavern({ id: 'u1', tags: ['customer'] })).toBe(false);
    }
  );
});
