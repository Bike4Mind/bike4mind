import { describe, expect, it } from 'vitest';
import { CreditHolderType } from '@bike4mind/common';
import { publicationCredential } from './publicationCredential';

describe('publicationCredential', () => {
  it('is undefined for a session request', () => {
    expect(publicationCredential({})).toBeUndefined();
  });

  it('has no billing org for a user-billed key', () => {
    expect(publicationCredential({ apiKeyInfo: { billingOwnerType: CreditHolderType.User } })).toEqual({
      billingOrganizationId: null,
    });
  });

  it("carries an org-billed key's org", () => {
    expect(
      publicationCredential({
        apiKeyInfo: { billingOwnerType: CreditHolderType.Organization, organizationId: 'org-1' },
      })
    ).toEqual({ billingOrganizationId: 'org-1' });
  });

  it('is present for a connector exchange key, which also sets apiKeyInfo', () => {
    const exchangeKey = { oauthExchangeClientId: 'client-1' } as Express.ApiKeyInfo;
    expect(publicationCredential({ apiKeyInfo: exchangeKey })).toEqual({ billingOrganizationId: null });
  });
});
