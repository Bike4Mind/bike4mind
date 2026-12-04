// @vitest-environment node
import { vi } from 'vitest';
import { describeAdminPermissionCases, type AdminPermissionCase } from '@server/__tests__/adminPermissionsHarness';

const state = vi.hoisted(() => ({ guard: undefined as unknown, options: undefined as unknown }));

vi.mock('@server/middlewares/baseApi', async () =>
  (await import('@server/__tests__/adminPermissionsHarness')).baseApiMock(state)
);

/** Each listed method admits orgs:manage, and no longer the users:moderate it declared before. */
const orgsManage = (file: string, allowedMethods: string[], methods = allowedMethods): AdminPermissionCase[] =>
  methods.map(method => ({
    file,
    method,
    permission: 'orgs:manage',
    allowedMethods,
    rejectedPermission: 'users:moderate',
  }));

const cases: AdminPermissionCase[] = [
  ...orgsManage('../organizations/[id]/members/index', ['POST']),
  // PATCH (role change) also needs a full admin; members.test.ts covers that refusal.
  ...orgsManage('../organizations/[id]/members/[userId]', ['DELETE', 'PATCH'], ['DELETE']),
  ...orgsManage('../spaces/index', ['GET']),
  ...orgsManage('../spaces/[id]/index', ['GET', 'DELETE']),
  ...orgsManage('../spaces/[id]/audit-events', ['GET']),
  ...orgsManage('../spaces/[id]/members/[userId]', ['DELETE']),
];

describeAdminPermissionCases(cases, state, file => import(/* @vite-ignore */ file));
