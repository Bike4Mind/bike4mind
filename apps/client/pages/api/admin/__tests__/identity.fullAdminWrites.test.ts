// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import type { Request, Response } from 'express';

const state = vi.hoisted(() => ({ guard: undefined as unknown, options: undefined as unknown }));

vi.mock('@server/middlewares/baseApi', async () =>
  (await import('@server/__tests__/adminPermissionsHarness')).baseApiMock(state)
);

/** Writes identity:manage does not cover: they still need a full admin. Pairs with identity.adminPermissions.test.ts. */
const fullAdminWrites = [
  ['../identity-providers/index', 'POST'],
  ['../identity-providers/[id]', 'PUT'],
  ['../oauth-clients/index', 'POST'],
  ['../partner-signup-rules/backfill', 'POST'],
] as const;

async function guardFor(file: string) {
  state.guard = undefined;
  vi.resetModules();
  await import(/* @vite-ignore */ file);
  return state.guard as (req: Request, res: Response, next: () => void) => void;
}

const run = (guard: Awaited<ReturnType<typeof guardFor>>, method: string, user: Record<string, unknown>) => {
  const next = vi.fn();
  guard({ method, user } as unknown as Request, {} as Response, next);
  return next;
};

describe.each(fullAdminWrites)('%s %s', (file, method) => {
  it('refuses an identity:manage delegate', async () => {
    const guard = await guardFor(file);
    expect(() =>
      run(guard, method, { isAdmin: false, adminPermissions: ['identity:manage', 'settings:manage'] })
    ).toThrow(/^Only full administrators can/);
  });

  it('allows a full admin', async () => {
    const guard = await guardFor(file);
    expect(run(guard, method, { isAdmin: true })).toHaveBeenCalledOnce();
  });
});
