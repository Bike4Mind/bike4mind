import { describe, expect, it } from 'vitest';
import { assertContractConventions } from '../assertContractConventions';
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
});
