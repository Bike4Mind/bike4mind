import { describe, expect, it } from 'vitest';
import { resolveRequestBillingOrgId } from '@bike4mind/server-utils/billing/apiKeyBillingOrg';
import { resolveMediaBillingOrgId } from './resolveMediaBillingOrgId';

describe('resolveMediaBillingOrgId', () => {
  it('is the function the media routes import under their own name', () => {
    expect(resolveMediaBillingOrgId).toBe(resolveRequestBillingOrgId);
  });
});
