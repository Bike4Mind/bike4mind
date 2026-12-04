import { canAdministerOrganization } from '@bike4mind/common';
import {
  adminSettingsRepository,
  artifactContentRepository,
  artifactRepository,
  installedAppBundleRepository,
  installedAppRepository,
  organizationRepository,
  scopedSettingsRepository,
} from '@bike4mind/database';
import { installedAppService } from '@bike4mind/services';
import { getPublishedArtifactsStorage } from '../utils/storage';
import { createAppFileStorage } from './appFileStorage';
import { createAppSourceRenderer } from './appSourceRenderer';

type AppFileStorage = installedAppService.AppFileStorage;
type GetAppBundleAdapters = installedAppService.GetAppBundleAdapters;
type RevokeAdapters = installedAppService.RevokeAdapters;
type InstallAppAdapters = installedAppService.InstallAppAdapters;
type InstalledAppCoreAdapters = installedAppService.InstalledAppCoreAdapters;

async function canAdminister(userId: string, organizationId: string): Promise<boolean> {
  const organization = await organizationRepository.findById(organizationId);
  return organization ? canAdministerOrganization({ id: userId }, organization) : false;
}

function coreAdapters(): InstalledAppCoreAdapters {
  return {
    db: {
      installedApps: installedAppRepository,
      artifacts: artifactRepository,
      settings: { adminSettings: adminSettingsRepository, scopedSettings: scopedSettingsRepository },
    },
    organizations: {
      findMembershipOrgIds: userId => organizationRepository.findMembershipOrgIds(userId),
      canAdminister,
    },
  };
}

function bundleStorage(): AppFileStorage {
  return createAppFileStorage(getPublishedArtifactsStorage());
}

/** Adapters for installedAppService.list. */
export function installedAppCoreAdapters(): InstalledAppCoreAdapters {
  return coreAdapters();
}

/** Adapters for installedAppService.revoke, which also releases the install's bundle. */
export function revokeAppAdapters(): RevokeAdapters {
  const core = coreAdapters();
  return {
    ...core,
    db: { ...core.db, installedAppBundles: installedAppBundleRepository },
    storage: bundleStorage(),
  };
}

/** Adapters for installedAppService.getBundle, which rebuilds a bundle that was released or replaced. */
export function installedAppBundleAdapters(): GetAppBundleAdapters {
  return installAppAdapters();
}

/** Adapters for installedAppService.install. */
export function installAppAdapters(): InstallAppAdapters {
  const core = coreAdapters();
  return {
    ...core,
    db: {
      ...core.db,
      installedAppBundles: installedAppBundleRepository,
      artifactContents: artifactContentRepository,
    },
    storage: bundleStorage(),
    renderSource: createAppSourceRenderer(),
  };
}

/**
 * Erasure hook (dataSubject BEFORE_ERASURE_HOOKS, on InstalledAppBundle): permanently deletes every
 * installed-app bundle file the user has stored. Idempotent. Shared runtime scripts hold no user
 * content and stay. The bundle and install records go through the registry.
 */
export async function purgeUserInstalledAppFiles(userId: string): Promise<void> {
  await installedAppService.purgeOwnerBundleFiles(userId, bundleStorage());
}
