import { beforeEach, describe, expect, it } from 'vitest';
import { ForbiddenError, NotFoundError } from '@bike4mind/common';
import { deleteArtifact } from '../artifactService/delete';
import { ALICE, BOB, CAROL, createHarness, type Harness } from './__tests__/harness';
import { buildAppBundle, generationFilesPrefix } from './bundle';
import { getBundle } from './getBundle';
import { install } from './install';
import { retireArtifactInstalls, RETIRE_PAGE_SIZE } from './retireArtifactInstalls';

const ART = 'artifact_html_shared_1_1';

let h: Harness;

beforeEach(() => {
  h = createHarness();
  h.addArtifact({ id: ART, userId: ALICE, visibility: 'public' });
});

const installAs = (userId: string) =>
  install(userId, { artifact_id: ART, artifact_version: 1, grants: [] }, h.adapters);

/** The author deletes the artifact through the service, as both DELETE routes do. */
const deleteAsAuthor = () =>
  deleteArtifact(
    ALICE,
    { id: ART, hardDelete: false },
    {
      db: {
        artifacts: {
          findOne: h.adapters.db.artifacts.findOne,
          update: async (data: { id: string; deletedAt?: Date }) => {
            h.updateArtifact(data.id, { deletedAt: data.deletedAt ?? null });
            return null;
          },
        } as never,
      },
      installedApps: h.adapters,
    }
  );

const ownerKeys = (ownerId: string) => [...h.storage.objects.keys()].filter(key => key.includes(`/owners/${ownerId}/`));

describe('retireArtifactInstalls', () => {
  it("revokes and releases an installer's copy on delete, though the installer never launched it", async () => {
    const bobs = await installAs(BOB);
    const carols = await installAs(CAROL);
    expect(ownerKeys(BOB)).not.toHaveLength(0);

    await deleteAsAuthor();

    for (const record of [bobs, carols]) {
      expect((await h.installedApps.findByAppId(record.app_id))?.status).toMatchObject({
        state: 'revoked',
        reason: 'artifact_deleted',
        revoked_by: { kind: 'system' },
      });
    }
    expect(h.installedAppBundles.bundles.size).toBe(0);
    expect(ownerKeys(BOB)).toEqual([]);
    expect(ownerKeys(CAROL)).toEqual([]);
  });

  it('attempts every copy when one release fails, then a repeated delete finishes the rest', async () => {
    await installAs(BOB);
    await installAs(CAROL);
    const bobsPrefix = generationFilesPrefix(BOB, (await h.installedAppBundles.findBySource(bobSource()))!.generation);
    let failOnce = true;
    h.storage.beforeDeletePrefix = async prefix => {
      if (prefix === bobsPrefix && failOnce) {
        failOnce = false;
        throw new Error('storage unavailable');
      }
    };

    await expect(deleteAsAuthor()).rejects.toThrow(AggregateError);
    expect(ownerKeys(CAROL)).toEqual([]);
    expect(await h.installedAppBundles.findBySource(bobSource())).toMatchObject({ state: 'releasing' });
    expect(ownerKeys(BOB)).not.toHaveLength(0);

    await expect(deleteAsAuthor()).rejects.toThrow(NotFoundError);
    expect(h.installedAppBundles.bundles.size).toBe(0);
    expect(ownerKeys(BOB)).toEqual([]);
  });

  it('does not retry for a caller who may not delete the artifact', async () => {
    await installAs(BOB);
    h.updateArtifact(ART, { deletedAt: new Date() });

    await expect(
      deleteArtifact(
        BOB,
        { id: ART, hardDelete: false },
        { db: { artifacts: h.adapters.db.artifacts as never }, installedApps: h.adapters }
      )
    ).rejects.toThrow(NotFoundError);
    expect(h.installedAppBundles.bundles.size).toBe(1);
  });

  it('pages through more bundles than fit in one page', async () => {
    const input = { kind: 'html' as const, source: '<p>x</p>', title: 'App' };
    const owners = Array.from({ length: RETIRE_PAGE_SIZE + 1 }, (_, index) => `owner${index}`);
    for (const ownerId of owners) {
      await buildAppBundle({ ownerId, artifactId: ART, artifactVersion: 1 }, input, h.adapters);
    }

    await retireArtifactInstalls([ART], h.adapters);

    expect(h.installedAppBundles.bundles.size).toBe(0);
    expect([...h.storage.objects.keys()].some(key => key.includes('/owners/'))).toBe(false);
  });

  it("leaves other artifacts' installs alone and is a no-op when run again", async () => {
    h.addArtifact({ id: 'artifact_html_other_1_1', userId: ALICE, visibility: 'public' });
    const kept = await install(
      BOB,
      { artifact_id: 'artifact_html_other_1_1', artifact_version: 1, grants: [] },
      h.adapters
    );
    await installAs(CAROL);

    await retireArtifactInstalls([ART], h.adapters);
    await retireArtifactInstalls([ART], h.adapters);

    expect((await h.installedApps.findByAppId(kept.app_id))?.status.state).toBe('active');
    expect(h.installedAppBundles.bundles.size).toBe(1);
    expect(ownerKeys(BOB)).not.toHaveLength(0);
  });

  describe('with an install in progress when the artifact is deleted', () => {
    async function expectNoCopyLeft(userId: string) {
      expect(await h.installedApps.findLiveByOwnerAndArtifact(userId, ART)).toBeNull();
      expect(ownerKeys(userId)).toEqual([]);
      expect([...h.installedAppBundles.bundles.keys()].some(key => key.includes(userId))).toBe(false);
    }

    it('leaves no copy when the delete completes before the install stores its pin', async () => {
      const insert = h.adapters.db.installedApps.insert;
      h.adapters.db.installedApps.insert = async record => {
        await deleteAsAuthor();
        return insert(record);
      };

      await expect(installAs(BOB)).rejects.toThrow(NotFoundError);
      await expectNoCopyLeft(BOB);
    });

    it('leaves no copy when the delete completes while the install rebuilds a released bundle', async () => {
      await installAs(CAROL);
      const findBySource = h.adapters.db.installedAppBundles.findBySource;
      let pinStored = false;
      const insert = h.adapters.db.installedApps.insert;
      h.adapters.db.installedApps.insert = async record => {
        const result = await insert(record);
        pinStored = true;
        return result;
      };
      h.adapters.db.installedAppBundles.findBySource = async source => {
        if (pinStored && source.ownerId === BOB) {
          pinStored = false;
          await deleteAsAuthor();
          // A release claimed the install's bundle, so the install takes its rebuild path.
          h.installedAppBundles.bundles.clear();
        }
        return findBySource(source);
      };

      await expect(installAs(BOB)).rejects.toThrow(NotFoundError);
      await expectNoCopyLeft(BOB);
      await expectNoCopyLeft(CAROL);
    });

    it('serves no URLs and leaves no copy when the delete completes during a launch that rebuilds', async () => {
      const installed = await installAs(BOB);
      const findBySource = h.adapters.db.installedAppBundles.findBySource;
      let deleted = false;
      h.adapters.db.installedAppBundles.findBySource = async source => {
        if (!deleted) {
          deleted = true;
          await deleteAsAuthor();
        }
        return findBySource(source);
      };

      await expect(getBundle(BOB, installed.app_id, h.adapters)).rejects.toThrow(ForbiddenError);
      expect((await h.installedApps.findByAppId(installed.app_id))?.status).toMatchObject({
        state: 'revoked',
        reason: 'artifact_deleted',
      });
      await expectNoCopyLeft(BOB);
    });

    it('serves no URLs and leaves no copy when the delete completes while a launch is building', async () => {
      const installed = await installAs(BOB);
      h.installedAppBundles.bundles.clear();
      h.storage.objects.clear();
      const findByArtifactVersion = h.adapters.db.artifactContents.findByArtifactVersion;
      h.adapters.db.artifactContents.findByArtifactVersion = async (artifactId, version) => {
        const content = await findByArtifactVersion(artifactId, version);
        await deleteAsAuthor();
        return content;
      };

      await expect(getBundle(BOB, installed.app_id, h.adapters)).rejects.toThrow(ForbiddenError);
      await expectNoCopyLeft(BOB);
    });
  });
});

function bobSource() {
  return { ownerId: BOB, artifactId: ART, artifactVersion: 1 };
}
