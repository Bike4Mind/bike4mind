// @vitest-environment node
import { vi } from 'vitest';
import { describeAdminPermissionCases, type AdminPermissionCase } from '@server/__tests__/adminPermissionsHarness';

const state = vi.hoisted(() => ({ guard: undefined as unknown, options: undefined as unknown }));

vi.mock('@server/middlewares/baseApi', async () =>
  (await import('@server/__tests__/adminPermissionsHarness')).baseApiMock(state)
);

/** A write that needs identity:manage: settings:manage alone, which these routes accepted before, is refused. */
const identityWrite = (file: string, method: string, allowedMethods = [method]): AdminPermissionCase => ({
  file,
  method,
  permission: 'identity:manage',
  allowedMethods,
  rejectedPermission: 'settings:manage',
});

/** A read that accepts identity:manage beside the permission it already took. */
const identityRead = (file: string, allowedMethods: string[] = ['GET']): AdminPermissionCase => ({
  file,
  method: 'GET',
  permission: 'identity:manage',
  allowedMethods,
  rejectedPermission: 'users:moderate',
});

const cases: AdminPermissionCase[] = [
  identityRead('../identity-providers/index', ['GET', 'POST']),
  identityWrite('../identity-providers/index', 'POST', ['GET', 'POST']),
  identityRead('../identity-providers/[id]', ['GET', 'PUT', 'DELETE']),
  identityWrite('../identity-providers/[id]', 'PUT', ['GET', 'PUT', 'DELETE']),
  identityRead('../oauth-clients/index', ['GET', 'POST']),
  identityWrite('../oauth-clients/index', 'POST', ['GET', 'POST']),
  identityRead('../oauth-clients/stats'),
  identityWrite('../oauth-clients/[id]/index', 'PATCH'),
  identityWrite('../oauth-clients/[id]/rotate-secret', 'POST'),
  {
    ...identityRead('../oauth-clients/[id]/roles/index', ['GET', 'POST']),
    // The roles list also admits settings:manage, so a support reader is not the refused one here.
    rejectedPermission: 'users:moderate',
  },
  identityRead('../partner-signup-rules/index', ['GET', 'POST']),
  identityWrite('../partner-signup-rules/index', 'POST', ['GET', 'POST']),
  identityWrite('../partner-signup-rules/[id]', 'PUT', ['PUT', 'DELETE']),
  identityWrite('../partner-signup-rules/backfill', 'POST'),
  // The Partner signups form lists grant packages, so the read also admits identity:manage; creating one does not.
  identityRead('../grant-packages/index', ['GET', 'POST']),
  {
    file: '../grant-packages/index',
    method: 'POST',
    permission: 'settings:manage',
    allowedMethods: ['GET', 'POST'],
    rejectedPermission: 'identity:manage',
  },
];

describeAdminPermissionCases(cases, state, file => import(/* @vite-ignore */ file));
