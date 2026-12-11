import { describe, it, expect, vi, beforeEach } from 'vitest';

// Covers the API key exposure ceiling on the author's Skill Market writes. Each pass case stops at the first
// step after the gate (a stubbed dependency), so nothing past the ceiling check runs.
const PAST_THE_GATE = new Error('past the exposure ceiling check');

const db = vi.hoisted(() => ({
  findSkill: vi.fn(),
  findVersion: vi.fn(),
  createListing: vi.fn(),
}));
vi.mock('@bike4mind/database', () => ({
  skillRepository: { findById: (...a: unknown[]) => db.findSkill(...a) },
  SkillListing: { create: (...a: unknown[]) => db.createListing(...a) },
  SkillListingVersion: { findById: async (...a: unknown[]) => db.findVersion(...a) },
  SkillListingImport: {},
  SkillListingProposal: {},
  SkillListingReport: {},
  SkillBundle: {},
}));
vi.mock('@bike4mind/database/models/ai/SkillListingModel', () => ({
  CLOSED_LISTING_STATUSES: ['delisted', 'withdrawn'],
  SkillListing: { find: () => ({ lean: async () => [] }) },
}));

const market = vi.hoisted(() => ({
  findListing: vi.fn(),
  loadMarketSettings: vi.fn(),
  withdrawListing: vi.fn(),
}));
vi.mock('@bike4mind/server-utils/skillMarket/market', async importOriginal => ({
  ...(await importOriginal<object>()),
  findListing: (...a: unknown[]) => market.findListing(...a),
  loadMarketSettings: (...a: unknown[]) => market.loadMarketSettings(...a),
  withdrawListing: (...a: unknown[]) => market.withdrawListing(...a),
  audienceIdsFor: async () => ({ orgIds: ['org-1'], spaceIds: ['space-1'] }),
  adminAudienceIdsFor: async () => ({ orgIds: [], spaceIds: [] }),
}));

const mockRescanVersion = vi.fn();
vi.mock('./submitVersion', () => ({
  submitListingVersion: vi.fn(),
  rescanVersion: (...a: unknown[]) => mockRescanVersion(...a),
}));
vi.mock('./classifySkill', () => ({ getOperationsClassifierLlm: vi.fn() }));

import type { ApiKeyExposureCeiling, SkillListingVisibility } from '@bike4mind/common';
import type { Logger } from '@bike4mind/observability';
import { ExposureCeilingError } from '@server/skills/exposureCeiling';
import { publishListing, rescanOwnVersion, submitNewVersion, withdrawOwnListing } from './author';

const AUTHOR = { id: 'author-1', createdAt: new Date(0) };
const logger = { error: vi.fn() } as unknown as Logger;
const CEILINGS: Array<ApiKeyExposureCeiling | undefined> = ['private', 'organization', 'public', undefined];

const listing = (visibility: SkillListingVisibility) => ({
  id: 'listing-1',
  authorUserId: AUTHOR.id,
  sourceSkillId: 'skill-1',
  status: 'approved',
  visibility,
  ...(visibility === 'organization' && { organizationId: 'org-1' }),
  ...(visibility === 'space' && { spaceId: 'space-1' }),
});

/** For each ceiling, whether the write passed the gate; a refusal is checked for its code and audience. */
async function outcomes(run: (ceiling?: ApiKeyExposureCeiling) => Promise<unknown>, audience?: string) {
  const passed: Record<string, boolean> = {};
  for (const ceiling of CEILINGS) {
    const error = await run(ceiling).then(
      () => null,
      (e: unknown) => e
    );
    if (error instanceof ExposureCeilingError) {
      expect(error.statusCode).toBe(403);
      expect(error.additionalInfo).toEqual({
        errorCode: 'exposure_ceiling_exceeded',
        exposure_ceiling: ceiling,
        ...(audience && { audience }),
      });
      passed[String(ceiling)] = false;
    } else {
      if (error && error !== PAST_THE_GATE) throw error;
      passed[String(ceiling)] = true;
    }
  }
  return passed;
}

beforeEach(() => {
  vi.clearAllMocks();
  db.findSkill.mockResolvedValue({ id: 'skill-1', userId: AUTHOR.id, name: 'review-pr' });
  market.loadMarketSettings.mockRejectedValue(PAST_THE_GATE);
  market.withdrawListing.mockResolvedValue(true);
});

describe('publishListing', () => {
  const publish = (visibility: SkillListingVisibility) => (exposureCeiling?: ApiKeyExposureCeiling) =>
    publishListing(AUTHOR, { skillId: 'skill-1', visibility, organizationId: 'org-1', spaceId: 'space-1' }, logger, {
      exposureCeiling,
    });

  it('holds a public or unlisted listing to a public ceiling', async () => {
    const expected = { private: false, organization: false, public: true, undefined: true };
    expect(await outcomes(publish('public'), 'public')).toEqual(expected);
    expect(await outcomes(publish('unlisted'), 'public')).toEqual(expected);
  });

  it('holds an organization or Space listing to an organization ceiling', async () => {
    const expected = { private: false, organization: true, public: true, undefined: true };
    expect(await outcomes(publish('organization'), 'organization')).toEqual(expected);
    expect(await outcomes(publish('space'), 'organization')).toEqual(expected);
  });

  it('creates nothing when refused', async () => {
    await expect(publish('public')('private')).rejects.toBeInstanceOf(ExposureCeilingError);
    expect(market.loadMarketSettings).not.toHaveBeenCalled();
    expect(db.createListing).not.toHaveBeenCalled();
  });
});

describe('submitNewVersion', () => {
  const submit = (exposureCeiling?: ApiKeyExposureCeiling) =>
    submitNewVersion(AUTHOR, 'listing-1', {}, logger, { exposureCeiling });

  beforeEach(() => {
    // The step after the gate loads the source skill.
    db.findSkill.mockRejectedValue(PAST_THE_GATE);
  });

  it("holds a version to the listing's audience", async () => {
    market.findListing.mockResolvedValue(listing('unlisted'));
    expect(await outcomes(submit, 'public')).toEqual({
      private: false,
      organization: false,
      public: true,
      undefined: true,
    });

    market.findListing.mockResolvedValue(listing('space'));
    expect(await outcomes(submit, 'organization')).toEqual({
      private: false,
      organization: true,
      public: true,
      undefined: true,
    });
  });
});

describe('rescanOwnVersion', () => {
  const rescan = (exposureCeiling?: ApiKeyExposureCeiling) =>
    rescanOwnVersion(AUTHOR, 'version-1', logger, { exposureCeiling });

  beforeEach(() => {
    db.findVersion.mockResolvedValue({ _id: 'version-1', listingId: 'listing-1', submittedByUserId: AUTHOR.id });
    mockRescanVersion.mockResolvedValue({ id: 'version-1' });
  });

  it("holds a rescan, which can turn a version live, to the listing's audience", async () => {
    market.findListing.mockResolvedValue(listing('organization'));
    expect(await outcomes(rescan, 'organization')).toEqual({
      private: false,
      organization: true,
      public: true,
      undefined: true,
    });
    expect(mockRescanVersion).toHaveBeenCalledTimes(3);
  });
});

describe('withdrawOwnListing', () => {
  it('refuses a key with any ceiling, and withdraws for a session or an uncapped key', async () => {
    market.findListing.mockResolvedValue(listing('organization'));
    expect(await outcomes(exposureCeiling => withdrawOwnListing(AUTHOR.id, 'listing-1', { exposureCeiling }))).toEqual({
      private: false,
      organization: false,
      public: false,
      undefined: true,
    });
    expect(market.withdrawListing).toHaveBeenCalledTimes(1);
  });
});
