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
      ['getInstalledAppAvailability', 'get', '/api/v1/installed-apps/availability', 'jwtOnly'],
    ]);
  });

  it('satisfy the public-contract conventions', () => {
    expect(() => assertContractConventions(INSTALLED_APP_CONTRACTS)).not.toThrow();
  });

  it('are registered in CONTRACTS exactly once each', () => {
    for (const contract of INSTALLED_APP_CONTRACTS) {
      expect(CONTRACTS.filter(registered => registered === contract)).toHaveLength(1);
      expect(CONTRACTS.filter(registered => registered.operationId === contract.operationId)).toHaveLength(1);
    }
  });
});
