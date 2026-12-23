import {
  ApiKeyScope,
  assertFullAdmin,
  ForbiddenError,
  MethodNotAllowedError,
  hasAdminPermission,
  meetsAdminPermissionRequirement,
  missingAdminPermissionMessage,
  type AdminPermissionRequirement,
} from '@bike4mind/common';
import type { Request, Response } from 'express';
import { API_KEY_SCOPE_ADMIN_PERMISSIONS } from '@bike4mind/server-utils/auth/apiKeyAdminScope';
import { baseApi } from './baseApi';

type AdminMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD' | 'OPTIONS';
type BaseApiOptions = NonNullable<Parameters<typeof baseApi>[0]>;
type AdminApiOptions = Omit<BaseApiOptions, 'auth' | 'allowedMethods'> & {
  auth?: true | 'jwtOnly';
  /** A list admits any one of its permissions, so a write permission can also open its own page's reads. */
  adminPermissions: Partial<Record<AdminMethod, AdminPermissionRequirement>>;
  /** Methods that also need full admin: the declared permission opens the page, never the action. */
  fullAdminMethods?: readonly AdminMethod[];
};
type PermissionRequest = {
  user?: Parameters<typeof hasAdminPermission>[0];
  apiKeyInfo?: { scopes: readonly string[] };
};

/**
 * `adminKeyScopes`: the key scopes that may reach this check, `admin:*` by default. A narrow admin scope
 * (API_KEY_SCOPE_ADMIN_PERMISSIONS) carries only the permissions apiKeyAuth passed through from the key's owner,
 * so the permission check below still decides.
 */
export function requireAdminPermission(
  req: PermissionRequest,
  requirement: AdminPermissionRequirement,
  adminKeyScopes: readonly string[] = [ApiKeyScope.ADMIN]
): void {
  if (req.apiKeyInfo && !adminKeyScopes.some(scope => req.apiKeyInfo?.scopes.includes(scope))) {
    throw new ForbiddenError('Insufficient API key permissions', { required_scopes: [...adminKeyScopes] });
  }
  if (!meetsAdminPermissionRequirement(req.user, requirement)) {
    throw new ForbiddenError(
      missingAdminPermissionMessage(requirement),
      typeof requirement === 'string' ? { required_permission: requirement } : { required_any_of: requirement }
    );
  }
}

export function adminApi<Req extends Request = Request, Res extends Response = Response>(options: AdminApiOptions) {
  const { adminPermissions, fullAdminMethods = [], ...baseOptions } = options;
  // A narrow admin scope reaches the permission check only on routes whose requiredScopes name it.
  const adminKeyScopes = [
    ApiKeyScope.ADMIN,
    ...(baseOptions.requiredScopes ?? []).filter(scope => API_KEY_SCOPE_ADMIN_PERMISSIONS[scope] !== undefined),
  ];
  const methods = Object.keys(adminPermissions);
  if (methods.length === 0) throw new Error('Admin routes must declare at least one permission');
  if (Object.values(adminPermissions).some(requirement => requirement?.length === 0)) {
    throw new Error('Admin route permission lists must not be empty');
  }

  return baseApi<Req, Res>({ ...baseOptions, allowedMethods: methods }).use((req, _res, next) => {
    const method = req.method === 'HEAD' && !adminPermissions.HEAD ? 'GET' : req.method;
    const requirement = adminPermissions[method as AdminMethod];
    if (!requirement) throw new MethodNotAllowedError('Admin route has no permission declared for this method');
    requireAdminPermission(req, requirement, adminKeyScopes);
    if (fullAdminMethods.includes(method as AdminMethod)) assertFullAdmin(req.user, 'perform this action');
    next();
  });
}
