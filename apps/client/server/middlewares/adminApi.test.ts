import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ApiKeyScope,
  ADMIN_PERMISSIONS,
  EMAIL_CAMPAIGNS_READ,
  EMAIL_CAMPAIGNS_SEND,
  type AdminPermissionId,
} from '@bike4mind/common';
import { adminPermissionsForKeyScopes, withholdAdminRoleExcept } from '@bike4mind/server-utils/auth/apiKeyAdminScope';
import type { Request, Response } from 'express';

const { state } = vi.hoisted(() => ({ state: { middleware: undefined as unknown, options: undefined as unknown } }));
vi.mock('./baseApi', () => ({
  baseApi: (options: unknown) => {
    state.options = options;
    const chain = {
      use: (middleware: unknown) => {
        state.middleware = middleware;
        return chain;
      },
    };
    return chain;
  },
}));
import { adminApi, requireAdminPermission } from './adminApi';

const runGuard = (method: string, permissions: AdminPermissionId[], isAdmin = false) => {
  const next = vi.fn();
  const middleware = state.middleware as (req: Request, res: Response, next: () => void) => void;
  middleware({ method, user: { isAdmin, adminPermissions: permissions } } as Request, {} as Response, next);
  return next;
};

beforeEach(() => {
  state.middleware = undefined;
  state.options = undefined;
});

describe('adminApi', () => {
  it.each(ADMIN_PERMISSIONS)('enforces the declared %s permission before the endpoint executes', permission => {
    adminApi({ adminPermissions: { POST: permission } });
    expect(() => runGuard('POST', permission === 'support:read' ? [] : ['support:read'])).toThrow(
      `Missing permission: ${permission}`
    );
    expect(runGuard('POST', [permission])).toHaveBeenCalledOnce();
  });

  it('permits support reads and existing full admins', () => {
    adminApi({ adminPermissions: { GET: 'support:read', POST: 'settings:manage' } });
    expect(runGuard('GET', ['support:read'])).toHaveBeenCalledOnce();
    expect(runGuard('POST', [], true)).toHaveBeenCalledOnce();
    expect(state.options).toMatchObject({ allowedMethods: ['GET', 'POST'] });
  });

  it('maps implicit HEAD to GET while refusing undeclared methods', () => {
    adminApi({ adminPermissions: { GET: 'support:read' } });
    expect(runGuard('HEAD', ['support:read'])).toHaveBeenCalledOnce();
    expect(() => runGuard('PATCH', [], true)).toThrow('no permission declared');
  });

  it('requires full admin on fullAdminMethods while the declared permission still opens the rest', () => {
    adminApi({ adminPermissions: { GET: 'settings:manage', POST: 'settings:manage' }, fullAdminMethods: ['POST'] });
    expect(() => runGuard('POST', ['settings:manage'])).toThrow('Only full administrators');
    expect(runGuard('GET', ['settings:manage'])).toHaveBeenCalledOnce();
    expect(runGuard('POST', [], true)).toHaveBeenCalledOnce();
  });

  it('rejects routes with no permission declarations', () => {
    expect(() => adminApi({ adminPermissions: {} })).toThrow('must declare');
    expect(() => adminApi({ adminPermissions: { GET: [] } })).toThrow('must not be empty');
  });

  it('admits any one permission of a listed requirement', () => {
    adminApi({ adminPermissions: { GET: ['support:read', 'settings:manage'] } });
    expect(runGuard('GET', ['settings:manage'])).toHaveBeenCalledOnce();
    expect(runGuard('GET', ['support:read'])).toHaveBeenCalledOnce();
    expect(() => runGuard('GET', ['users:moderate'])).toThrow('Missing permission: support:read or settings:manage');
  });

  it('keeps API key scopes independent of the owner permissions', () => {
    expect(() =>
      requireAdminPermission({ user: { isAdmin: true }, apiKeyInfo: { scopes: [] } }, 'settings:manage')
    ).toThrow('API key permissions');
    expect(() =>
      requireAdminPermission(
        { user: { adminPermissions: ['credits:adjust'] }, apiKeyInfo: { scopes: [ApiKeyScope.ADMIN] } },
        'credits:adjust'
      )
    ).not.toThrow();
    expect(() =>
      requireAdminPermission(
        { user: { adminPermissions: ['support:read'] }, apiKeyInfo: { scopes: [ApiKeyScope.ADMIN] } },
        'credits:adjust'
      )
    ).toThrow('Missing permission: credits:adjust');
  });

  it('reports the denied requirement in the error details', () => {
    const details = (requirement: Parameters<typeof requireAdminPermission>[1]) => {
      try {
        requireAdminPermission({ user: { adminPermissions: [] } }, requirement);
      } catch (err) {
        return (err as { additionalInfo?: unknown }).additionalInfo;
      }
    };
    expect(details(['support:read', 'settings:manage'])).toEqual({
      required_any_of: ['support:read', 'settings:manage'],
    });
    expect(details('settings:manage')).toEqual({ required_permission: 'settings:manage' });
  });

  it('refuses a request with no user', () => {
    expect(() => requireAdminPermission({}, 'support:read')).toThrow('Missing permission: support:read');
  });
});

describe('adminApi with a narrow admin key scope (email-campaigns:write)', () => {
  type Owner = { isAdmin?: boolean; adminPermissions?: string[]; roleAdminPermissions?: string[] };

  // What apiKeyAuth does for a key without admin:*: withhold the owner's admin role but pass through the
  // permissions the key's scopes carry, then the route's guard runs.
  const runKeyGuard = (method: string, owner: Owner, scopes: string[]) => {
    const user: Owner = scopes.includes(ApiKeyScope.ADMIN)
      ? { ...owner }
      : withholdAdminRoleExcept({ ...owner }, adminPermissionsForKeyScopes(scopes));
    const next = vi.fn();
    const middleware = state.middleware as (req: Request, res: Response, next: () => void) => void;
    middleware({ method, user, apiKeyInfo: { scopes } } as unknown as Request, {} as Response, next);
    return next;
  };
  const emailRoute = () =>
    adminApi({
      adminPermissions: { GET: EMAIL_CAMPAIGNS_READ, POST: EMAIL_CAMPAIGNS_SEND },
      requiredScopes: [ApiKeyScope.ADMIN, ApiKeyScope.EMAIL_CAMPAIGNS_WRITE],
    });
  const forbidden = (run: () => unknown) => {
    try {
      run();
    } catch (error) {
      return error as { statusCode?: number; additionalInfo?: Record<string, unknown> };
    }
    throw new Error('expected a 403');
  };

  it('admits the key when its owner holds email:manage', () => {
    emailRoute();
    const owner = { adminPermissions: ['email:manage'] };
    expect(runKeyGuard('POST', owner, [ApiKeyScope.EMAIL_CAMPAIGNS_WRITE])).toHaveBeenCalledOnce();
    expect(runKeyGuard('GET', owner, [ApiKeyScope.EMAIL_CAMPAIGNS_WRITE])).toHaveBeenCalledOnce();
  });

  it('admits the key of a full admin, or of an owner holding email:manage through a role', () => {
    emailRoute();
    expect(runKeyGuard('POST', { isAdmin: true }, [ApiKeyScope.EMAIL_CAMPAIGNS_WRITE])).toHaveBeenCalledOnce();
    expect(
      runKeyGuard('POST', { roleAdminPermissions: ['email:manage'] }, [ApiKeyScope.EMAIL_CAMPAIGNS_WRITE])
    ).toHaveBeenCalledOnce();
  });

  it('refuses a key without the scope with 403', () => {
    emailRoute();
    const error = forbidden(() => runKeyGuard('POST', { isAdmin: true }, [ApiKeyScope.READ_NOTEBOOKS]));
    expect(error.statusCode).toBe(403);
    expect(error.additionalInfo).toEqual({
      required_scopes: [ApiKeyScope.ADMIN, ApiKeyScope.EMAIL_CAMPAIGNS_WRITE],
    });
  });

  it('refuses the key with 403 when its owner lacks email:manage, whatever else the owner holds', () => {
    emailRoute();
    const owner = { adminPermissions: ['email:send', 'settings:manage', 'support:read'] };
    const error = forbidden(() => runKeyGuard('POST', owner, [ApiKeyScope.EMAIL_CAMPAIGNS_WRITE]));
    expect(error.statusCode).toBe(403);
    expect(error.additionalInfo).toMatchObject({ required_any_of: EMAIL_CAMPAIGNS_SEND });
  });

  it('never passes the owner email:send or any other admin permission through the key', () => {
    const user = withholdAdminRoleExcept(
      { isAdmin: true, adminPermissions: ['settings:manage'] as string[] },
      adminPermissionsForKeyScopes([ApiKeyScope.EMAIL_CAMPAIGNS_WRITE])
    );
    expect(user.isAdmin).toBe(false);
    expect(user.adminPermissions).toEqual(['email:manage']);
  });

  it('refuses the scope on a route whose requiredScopes do not name it, even for a full admin owner', () => {
    adminApi({ adminPermissions: { GET: EMAIL_CAMPAIGNS_READ }, requiredScopes: [ApiKeyScope.ADMIN] });
    expect(() => runKeyGuard('GET', { isAdmin: true }, [ApiKeyScope.EMAIL_CAMPAIGNS_WRITE])).toThrow(
      'Insufficient API key permissions'
    );
  });

  it('keeps admitting an admin:* key and a browser session', () => {
    emailRoute();
    expect(runKeyGuard('POST', { isAdmin: true }, [ApiKeyScope.ADMIN])).toHaveBeenCalledOnce();
    expect(runGuard('POST', ['email:send'])).toHaveBeenCalledOnce();
  });
});
