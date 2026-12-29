import { beforeEach, describe, expect, it } from 'vitest';
import { availability } from './availability';
import { ALICE, BOB, createHarness, ORG_A, type Harness } from './__tests__/harness';

const ART = 'art-own';

let h: Harness;

beforeEach(() => {
  h = createHarness();
});

const availableTo = (userId: string, artifactId = ART) => availability(userId, artifactId, h.adapters);

const addOrgArtifact = () => h.addArtifact({ id: ART, userId: BOB, organizationId: ORG_A, canRead: [ALICE] });

describe('availability', () => {
  it("is true for a member's organization artifact when only the organization turns it on", async () => {
    h.setPlatformSetting(false);
    h.setOrgSetting(ORG_A, true);
    h.joinOrg(ALICE, ORG_A);
    addOrgArtifact();

    expect(await availableTo(ALICE)).toEqual({ available: true });
  });

  it("is false for a member's organization artifact when the organization turns it off", async () => {
    h.setOrgSetting(ORG_A, false);
    h.joinOrg(ALICE, ORG_A);
    addOrgArtifact();

    expect(await availableTo(ALICE)).toEqual({ available: false });
  });

  it('follows the platform value for a personal artifact', async () => {
    h.joinOrg(ALICE, ORG_A);
    h.setOrgSetting(ORG_A, false);
    h.addArtifact({ id: ART, userId: ALICE });

    expect(await availableTo(ALICE)).toEqual({ available: true });
    h.setPlatformSetting(false);
    expect(await availableTo(ALICE)).toEqual({ available: false });
  });

  it('follows the platform value for a non-member of the organization', async () => {
    h.setOrgSetting(ORG_A, false);
    addOrgArtifact();

    expect(await availableTo(ALICE)).toEqual({ available: true });
  });

  it('is false when the platform turns Artifacts off', async () => {
    h.setOrgSetting(ORG_A, true);
    h.joinOrg(ALICE, ORG_A);
    addOrgArtifact();
    h.setArtifactsEnabled(false);

    expect(await availableTo(ALICE)).toEqual({ available: false });
  });

  it('is false for a missing, deleted or unreadable artifact', async () => {
    h.addArtifact({ id: ART, userId: BOB });
    h.addArtifact({ id: 'art-deleted', userId: ALICE, deletedAt: new Date() });

    expect(await availableTo(ALICE, 'art-missing')).toEqual({ available: false });
    expect(await availableTo(ALICE, 'art-deleted')).toEqual({ available: false });
    expect(await availableTo(ALICE)).toEqual({ available: false });
  });
});
