// @vitest-environment node
import { vi } from 'vitest';
import { describeAdminPermissionCases, type AdminPermissionCase } from '@server/__tests__/adminPermissionsHarness';

const state = vi.hoisted(() => ({ guard: undefined as unknown, options: undefined as unknown }));

vi.mock('@server/middlewares/baseApi', async () =>
  (await import('@server/__tests__/adminPermissionsHarness')).baseApiMock(state)
);

/** Each route admits orgs:manage on every method, and no longer the users:moderate it declared before. */
const orgsManage = (file: string, allowedMethods: string[]): AdminPermissionCase[] =>
  allowedMethods.map(method => ({
    file,
    method,
    permission: 'orgs:manage',
    allowedMethods,
    rejectedPermission: 'users:moderate',
  }));

const cases: AdminPermissionCase[] = [
  ...orgsManage('../organizations/[id]/members/index', ['POST']),
  ...orgsManage('../organizations/[id]/members/[userId]', ['DELETE', 'PATCH']),
  ...orgsManage('../spaces/index', ['GET']),
  ...orgsManage('../spaces/[id]/index', ['GET', 'DELETE']),
  ...orgsManage('../spaces/[id]/audit-events', ['GET']),
  ...orgsManage('../spaces/[id]/members/[userId]', ['DELETE']),
];

describeAdminPermissionCases(cases, state, file => import(/* @vite-ignore */ file));
