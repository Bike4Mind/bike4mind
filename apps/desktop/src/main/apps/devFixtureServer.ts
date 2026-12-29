import { randomBytes } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { extname, join, relative, sep } from 'node:path';
import {
  APP_BRIDGE_API_VERSION,
  APP_BUNDLE_FORMAT_VERSION,
  APP_MANIFEST_VERSION,
  computeAppBundleHash,
  isAppId,
  type AppBundleFile,
  type AppId,
  type AppManifest,
  type InstallAppRequest,
} from '@bike4mind/common';
import { contentHash } from './bundleStore';
import { InstalledAppsServerError, type InstalledAppsServer } from './serverClient';

/**
 * DEVELOPMENT ONLY: an InstalledAppsServer over a folder, so the runtime and the install UI can
 * be exercised without a backend. Never used by a packaged build (see index.ts).
 *
 * Each subfolder named like an app id is one installed app; its files are the bundle and
 * `index.html` the entry. The folder is re-read on every list, so editing a file is a new bundle
 * the next refresh sees. A `.tamper` file makes the served descriptor lie about its hash, to see a
 * bundle refused; a `.disabled` file lists the app disabled. Revoking marks the app revoked in
 * memory, as the server would. Installing gives the requested artifact to a fixture that has none
 * (or was revoked), so the install UI has something to list.
 */
export async function createDevFixtureServer(directory: string): Promise<InstalledAppsServer> {
  let fixtures = new Map<AppId, Fixture>();
  const reload = async () => {
    const next = new Map<AppId, Fixture>();
    for (const name of await readdir(directory)) {
      if (!isAppId(name)) continue;
      next.set(name, await readFixture(join(directory, name), name));
    }
    fixtures = next;
  };
  await reload();
  const revoked = new Set<AppId>();
  const installed = new Map<AppId, InstallAppRequest>();
  const now = new Date().toISOString();

  function listPage() {
    return {
      data: [...fixtures.values()].map(fixture => ({
        app_id: fixture.appId,
        owner_id: DEV_OBJECT_ID,
        organization_id: null,
        artifact_id: installed.get(fixture.appId)?.artifact_id ?? DEV_OBJECT_ID,
        artifact_version: installed.get(fixture.appId)?.artifact_version ?? 1,
        bundle_hash: fixture.descriptor.hash,
        name: installed.get(fixture.appId)?.name ?? fixture.descriptor.manifest.name,
        ...(installed.get(fixture.appId)?.icon ? { icon: installed.get(fixture.appId)?.icon } : {}),
        grants: [],
        declined: [],
        status: revoked.has(fixture.appId)
          ? { state: 'revoked', reason: 'user_request', revoked_at: now, revoked_by: { kind: 'system' } }
          : fixture.disabled
            ? { state: 'disabled', reason: 'organization_setting', disabled_at: now, disabled_by: { kind: 'system' } }
            : { state: 'active' },
        created_at: now,
        updated_at: now,
      })),
      next_cursor: null,
    };
  }

  return {
    listInstalledApps: async () => {
      await reload();
      return listPage();
    },

    installApp: async request => {
      const appId = [...fixtures.keys()].find(id => revoked.has(id) || !installed.has(id));
      if (!appId) throw new InstalledAppsServerError({ kind: 'http', status: 409, message: 'No free fixture' });
      revoked.delete(appId);
      installed.set(appId, request);
      return listPage().data.find(record => record.app_id === appId);
    },
    fetchSettings: async () => [{ settingName: 'EnableInstalledApps', settingValue: true }],
    fetchAvailability: async () => ({ available: true }),

    revokeInstalledApp: async appId => {
      if (!fixtures.has(appId)) throw new InstalledAppsServerError({ kind: 'http', status: 404, message: 'Not found' });
      revoked.add(appId);
      return {};
    },
    fetchBundle: async appId => {
      const fixture = fixtures.get(appId);
      if (!fixture) throw new InstalledAppsServerError({ kind: 'http', status: 404, message: 'Not found' });
      return {
        bundle: fixture.served,
        downloads: fixture.descriptor.files.map(file => ({ path: file.path, url: devFileUrl(appId, file.path) })),
        expires_at: new Date(Date.now() + 60_000).toISOString(),
      };
    },
    downloadFile: async url => {
      const match = /^https:\/\/installed-app-fixtures\.invalid\/([^/]+)\/(.+)$/.exec(url);
      const fixture = match && isAppId(match[1]) ? fixtures.get(match[1]) : undefined;
      if (!match || !fixture) throw new InstalledAppsServerError({ kind: 'http', status: 404, message: 'Not found' });
      const path = decodeURIComponent(match[2]);
      if (!fixture.descriptor.files.some(file => file.path === path)) {
        throw new InstalledAppsServerError({ kind: 'http', status: 404, message: 'Not found' });
      }
      return new Uint8Array(await readFile(join(fixture.directory, path)));
    },
  };
}

type Fixture = {
  appId: AppId;
  directory: string;
  descriptor: { hash: string; manifest: AppManifest; files: AppBundleFile[] };
  /** What fetchBundle sends: the descriptor, or a tampered copy of it. */
  served: unknown;
  disabled: boolean;
};

// Minted per run: an ObjectId-shaped placeholder for fields the record schema requires.
const DEV_OBJECT_ID = randomBytes(12).toString('hex');

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

async function readFixture(directory: string, appId: AppId): Promise<Fixture> {
  const files: AppBundleFile[] = [];
  let tampered = false;
  let disabled = false;
  for (const absolute of await listFiles(directory)) {
    const path = relative(directory, absolute).split(sep).join('/');
    if (path === '.tamper') {
      tampered = true;
      continue;
    }
    if (path === '.disabled') {
      disabled = true;
      continue;
    }
    const bytes = new Uint8Array(await readFile(absolute));
    files.push({
      path,
      size: bytes.byteLength,
      hash: contentHash(bytes),
      content_type: CONTENT_TYPES[extname(path)] ?? 'application/octet-stream',
    });
  }
  const manifest: AppManifest = {
    manifest_version: APP_MANIFEST_VERSION,
    api_version: APP_BRIDGE_API_VERSION,
    name: appId,
    entry: 'index.html',
    capabilities: [],
  };
  const hash = await computeAppBundleHash({ manifest, files });
  const descriptor = {
    format_version: APP_BUNDLE_FORMAT_VERSION,
    hash,
    artifact_id: DEV_OBJECT_ID,
    artifact_version: 1,
    manifest,
    files,
  };
  const served = tampered ? { ...descriptor, manifest: { ...manifest, name: `${appId} (tampered)` } } : descriptor;
  return { appId, directory, descriptor, served, disabled };
}

function devFileUrl(appId: AppId, path: string): string {
  return `https://installed-app-fixtures.invalid/${appId}/${encodeURIComponent(path)}`;
}

async function listFiles(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const absolute = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...(await listFiles(absolute)));
    else if (entry.isFile()) files.push(absolute);
  }
  return files;
}
