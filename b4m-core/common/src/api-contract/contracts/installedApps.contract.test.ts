import { describe, expect, it } from 'vitest';
import { assertContractConventions } from '../assertContractConventions';
import { CONTRACTS } from './index';
import { INSTALLED_APP_CONTRACTS } from './installedApps.contract';

describe('installed-app contracts', () => {
  it('pin operation ids, verbs and paths, and accept a JWT only', () => {
    expect(INSTALLED_APP_CONTRACTS.map(c => [c.operationId, c.method, c.path, c.auth])).toEqual([
      ['installApp', 'post', '/api/v1/installed-apps', 'jwtOnly'],
      ['listInstalledApps', 'get', '/api/v1/installed-apps', 'jwtOnly'],
      ['revokeInstalledApp', 'delete', '/api/v1/installed-apps/{appId}', 'jwtOnly'],
      ['getInstalledAppBundle', 'get', '/api/v1/installed-apps/{appId}/bundle', 'jwtOnly'],
    ]);
  });

  it('satisfy the public-contract conventions', () => {
    expect(() => assertContractConventions(INSTALLED_APP_CONTRACTS)).not.toThrow();
  });

  // They are registered with their handlers later; this keeps that registration collision-free.
  it('collide with no registered contract on operation id or route', () => {
    const registeredIds = new Set(CONTRACTS.map(c => c.operationId));
    const registeredRoutes = new Set(CONTRACTS.map(c => `${c.method} ${c.path}`));
    for (const contract of INSTALLED_APP_CONTRACTS) {
      expect(registeredIds.has(contract.operationId)).toBe(false);
      expect(registeredRoutes.has(`${contract.method} ${contract.path}`)).toBe(false);
    }
  });
});
