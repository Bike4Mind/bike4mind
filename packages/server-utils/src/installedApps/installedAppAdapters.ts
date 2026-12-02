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
import type { installedAppService } from '@bike4mind/services';
import { getPublishedArtifactsStorage } from '../utils/storage';
import { createAppFileStorage } from './appFileStorage';
import { createAppSourceRenderer } from './appSourceRenderer';

type AppFileStorage = installedAppService.AppFileStorage;
type GetAppBundleAdapters = installedAppService.GetAppBundleAdapters;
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

/** Adapters for installedAppService.list and revoke. */
export function installedAppCoreAdapters(): InstalledAppCoreAdapters {
  return coreAdapters();
}

/** Adapters for installedAppService.getBundle. */
export function installedAppBundleAdapters(): GetAppBundleAdapters {
  const core = coreAdapters();
  return {
    ...core,
    db: { ...core.db, installedAppBundles: installedAppBundleRepository },
    storage: bundleStorage(),
  };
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
