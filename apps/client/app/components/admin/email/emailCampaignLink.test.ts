import { describe, it, expect } from 'vitest';
import { parseAdminSearch } from '../adminTabParams';
import { buildEmailCampaignLink } from './emailCampaignLink';

const CAMPAIGN_ID = '0123456789abcdef01234567';

describe('buildEmailCampaignLink', () => {
  it('builds the absolute admin link', () => {
    expect(buildEmailCampaignLink('https://app.example', CAMPAIGN_ID)).toBe(
      `https://app.example/admin?tab=email-marketing&emailCampaign=${CAMPAIGN_ID}`
    );
  });

  it('is read back by the admin route as the same tab and campaign', () => {
    const { searchParams } = new URL(buildEmailCampaignLink('https://app.example', CAMPAIGN_ID));

    expect(parseAdminSearch(Object.fromEntries(searchParams))).toMatchObject({
      tab: 'email-marketing',
      emailCampaign: CAMPAIGN_ID,
    });
  });

  it('encodes the id so it cannot add params', () => {
    const { searchParams } = new URL(buildEmailCampaignLink('https://app.example', 'x&tab=users'));

    expect(searchParams.getAll('tab')).toEqual(['email-marketing']);
    expect(searchParams.get('emailCampaign')).toBe('x&tab=users');
  });
});
