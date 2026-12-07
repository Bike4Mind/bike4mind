// Test-only builders for the installed-app tests; imported by *.test.ts files alone.
import {
  APP_BRIDGE_API_VERSION,
  APP_BUNDLE_FORMAT_VERSION,
  APP_MANIFEST_VERSION,
  computeAppBundleHash,
  type AppBundleFile,
  type AppContentHash,
  type AppId,
  type AppManifest,
} from '@bike4mind/common';
import { contentHash } from '../bundleStore';

export const OBJECT_ID = 'a1b2c3d4e5f6a1b2c3d4e5f6';
export const NOW = '2026-12-01T00:00:00.000Z';

export function appId(value: string): AppId {
  return value as AppId;
}

export type BuiltBundle = {
  descriptor: {
    format_version: number;
    hash: AppContentHash;
    artifact_id: string;
    artifact_version: number;
    manifest: AppManifest;
    files: AppBundleFile[];
  };
  bytes: Map<string, Uint8Array>;
  downloads: { path: string; url: string }[];
};

export async function buildBundle(
  files: Record<string, string>,
  manifest: Partial<AppManifest> = {}
): Promise<BuiltBundle> {
  const bytes = new Map(Object.entries(files).map(([path, text]) => [path, new TextEncoder().encode(text)]));
  const entries: AppBundleFile[] = [...bytes].map(([path, content]) => ({
    path,
    size: content.byteLength,
    hash: contentHash(content),
    content_type: path.endsWith('.html') ? 'text/html; charset=utf-8' : 'text/javascript; charset=utf-8',
  }));
  const fullManifest: AppManifest = {
    manifest_version: APP_MANIFEST_VERSION,
    api_version: APP_BRIDGE_API_VERSION,
    name: 'Test app',
    entry: 'index.html',
    capabilities: [],
    ...manifest,
  };
  const hash = await computeAppBundleHash({ manifest: fullManifest, files: entries });
  return {
    descriptor: {
      format_version: APP_BUNDLE_FORMAT_VERSION,
      hash,
      artifact_id: OBJECT_ID,
      artifact_version: 3,
      manifest: fullManifest,
      files: entries,
    },
    bytes,
    downloads: entries.map(file => ({ path: file.path, url: `https://downloads.test/${file.hash.slice(7)}` })),
  };
}

export function bundleResponse(bundle: BuiltBundle, descriptor: unknown = bundle.descriptor): unknown {
  return { bundle: descriptor, downloads: bundle.downloads, expires_at: NOW };
}

/** A strict-valid install record; `overrides` may break it on purpose. */
export function installRecord(id: string, bundleHash: AppContentHash, overrides: Record<string, unknown> = {}) {
  return {
    app_id: id,
    owner_id: OBJECT_ID,
    organization_id: null,
    artifact_id: OBJECT_ID,
    artifact_version: 3,
    bundle_hash: bundleHash,
    name: `App ${id}`,
    grants: [],
    declined: [],
    status: { state: 'active' },
    created_at: NOW,
    updated_at: NOW,
    ...overrides,
  };
}

export const REVOKED_STATUS = {
  state: 'revoked',
  reason: 'user_request',
  revoked_at: NOW,
  revoked_by: { kind: 'system' },
};

export const DISABLED_STATUS = {
  state: 'disabled',
  reason: 'organization_setting',
  disabled_at: NOW,
  disabled_by: { kind: 'system' },
};
