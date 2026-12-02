import { describe, expect, it } from 'vitest';
import { AppBundleFetchResponseSchema, InstallAppRequestSchema } from './api';
import { AppBundleDescriptorSchema, type AppBundleDescriptor } from './bundle';
import { InstalledAppSchema, type InstalledApp } from './installRecord';
import { AppBundlePathSchema, AppManifestSchema, type AppManifest } from './manifest';

const HASH = `sha256:${'a'.repeat(64)}`;
const OTHER_HASH = `sha256:${'b'.repeat(64)}`;
const ARTIFACT_ID = '664f1c2b9a1e4d0012ab34cd';
const USER_ID = '507f1f77bcf86cd799439011';
const NOW = '2026-12-02T10:00:00.000Z';

const manifest: AppManifest = {
  api_version: 1,
  name: 'Pomodoro',
  icon: 'img/logo.svg',
  entry: 'index.html',
  capabilities: [{ kind: 'notifications' }],
};

const file = (path: string) => ({ path, size: 10, hash: OTHER_HASH, content_type: 'text/plain' });

const bundle: AppBundleDescriptor = {
  hash: HASH,
  artifact_id: ARTIFACT_ID,
  artifact_version: 3,
  manifest,
  files: [file('index.html'), file('img/logo.svg'), file('js/app.js')],
};

const install: InstalledApp = {
  app_id: InstalledAppSchema.shape.app_id.parse('pomodoro'),
  owner_id: USER_ID,
  organization_id: null,
  artifact_id: ARTIFACT_ID,
  artifact_version: 3,
  bundle_hash: HASH,
  name: 'Pomodoro',
  grants: [{ capability: { kind: 'notifications' }, granted_at: NOW }],
  status: { state: 'active' },
  created_at: NOW,
  updated_at: NOW,
};

describe('AppBundlePathSchema', () => {
  it.each(['index.html', 'js/app.js', 'sub/page.html', 'my file.css'])('accepts %s', path => {
    expect(AppBundlePathSchema.safeParse(path).success).toBe(true);
  });

  it.each([
    '',
    '/index.html',
    '../secret',
    'a/../b',
    './a',
    'a//b',
    'a/',
    'a\\b',
    'a?b',
    'a#b',
    'a%2e',
    'caf\u00e9.js',
  ])('rejects %j', path => {
    expect(AppBundlePathSchema.safeParse(path).success).toBe(false);
  });
});

describe('AppManifestSchema', () => {
  it('accepts a minimal manifest with no icon or capabilities', () => {
    expect(
      AppManifestSchema.safeParse({ api_version: 1, name: 'A', entry: 'index.html', capabilities: [] }).success
    ).toBe(true);
  });

  it.each([
    ['api_version 0', { ...manifest, api_version: 0 }],
    ['a fractional api_version', { ...manifest, api_version: 1.5 }],
    ['a blank name', { ...manifest, name: '   ' }],
    ['an absolute entry', { ...manifest, entry: '/index.html' }],
    ['a duplicate capability kind', { ...manifest, capabilities: [{ kind: 'tray' }, { kind: 'tray' }] }],
  ])('rejects %s', (_label, value) => {
    expect(AppManifestSchema.safeParse(value).success).toBe(false);
  });
});

describe('AppBundleDescriptorSchema', () => {
  it('accepts a consistent bundle', () => {
    expect(AppBundleDescriptorSchema.parse(bundle)).toEqual(bundle);
  });

  it('rejects a bundle missing its entry or icon file', () => {
    const withoutEntry = { ...bundle, files: bundle.files.filter(f => f.path !== 'index.html') };
    const withoutIcon = { ...bundle, files: bundle.files.filter(f => f.path !== 'img/logo.svg') };
    expect(AppBundleDescriptorSchema.safeParse(withoutEntry).error?.issues[0]?.path).toEqual(['manifest', 'entry']);
    expect(AppBundleDescriptorSchema.safeParse(withoutIcon).error?.issues[0]?.path).toEqual(['manifest', 'icon']);
  });

  it('rejects duplicate paths and malformed hashes', () => {
    expect(
      AppBundleDescriptorSchema.safeParse({ ...bundle, files: [...bundle.files, file('js/app.js')] }).success
    ).toBe(false);
    expect(AppBundleDescriptorSchema.safeParse({ ...bundle, hash: 'a'.repeat(64) }).success).toBe(false);
    expect(AppBundleDescriptorSchema.safeParse({ ...bundle, hash: `sha256:${'A'.repeat(64)}` }).success).toBe(false);
    expect(AppBundleDescriptorSchema.safeParse({ ...bundle, hash: `md5:${'a'.repeat(32)}` }).success).toBe(false);
  });
});

describe('InstalledAppSchema', () => {
  it('accepts personal and organization installs in one shape', () => {
    expect(InstalledAppSchema.parse(install)).toEqual(install);
    expect(InstalledAppSchema.safeParse({ ...install, organization_id: ARTIFACT_ID }).success).toBe(true);
  });

  it('requires organization_id to be present, as null for a personal install', () => {
    const { organization_id: _omitted, ...withoutOrganization } = install;
    expect(InstalledAppSchema.safeParse(withoutOrganization).success).toBe(false);
  });

  it('accepts each status with its own fields', () => {
    const statuses = [
      { state: 'active' },
      { state: 'disabled', reason: 'organization_setting', disabled_at: NOW },
      { state: 'revoked', revoked_at: NOW, revoked_by: USER_ID },
    ];
    for (const status of statuses) {
      expect(InstalledAppSchema.safeParse({ ...install, status }).success).toBe(true);
    }
  });

  it.each([
    ['revoked without revoked_at', { state: 'revoked', revoked_by: USER_ID }],
    ['disabled with an unknown reason', { state: 'disabled', reason: 'tired', disabled_at: NOW }],
    ['an unknown state', { state: 'paused' }],
  ])('rejects a status %s', (_label, status) => {
    expect(InstalledAppSchema.safeParse({ ...install, status }).success).toBe(false);
  });

  it('rejects two grants of one capability kind, and a non-ISO timestamp', () => {
    const grant = { capability: { kind: 'tray' }, granted_at: NOW };
    expect(InstalledAppSchema.safeParse({ ...install, grants: [grant, grant] }).success).toBe(false);
    expect(InstalledAppSchema.safeParse({ ...install, created_at: 'yesterday' }).success).toBe(false);
  });

  it('rejects an app id that is not a hostname label', () => {
    expect(InstalledAppSchema.safeParse({ ...install, app_id: 'Pomodoro' }).success).toBe(false);
  });
});

describe('InstallAppRequestSchema', () => {
  it('accepts a request with grants', () => {
    const request = { artifact_id: ARTIFACT_ID, artifact_version: 3, grants: [{ kind: 'notifications' }] };
    expect(InstallAppRequestSchema.parse(request)).toEqual(request);
  });

  it('requires a pinned version', () => {
    expect(InstallAppRequestSchema.safeParse({ artifact_id: ARTIFACT_ID, grants: [] }).success).toBe(false);
  });
});

describe('AppBundleFetchResponseSchema', () => {
  const downloads = bundle.files.map(({ path }) => ({ path, url: `https://cdn.example.com/${path}` }));

  it('accepts one download per bundle file', () => {
    expect(AppBundleFetchResponseSchema.safeParse({ bundle, downloads, expires_at: NOW }).success).toBe(true);
  });

  it('rejects a missing or extra download, and a non-http URL', () => {
    expect(
      AppBundleFetchResponseSchema.safeParse({ bundle, downloads: downloads.slice(1), expires_at: NOW }).success
    ).toBe(false);
    const extra = [...downloads.slice(1), { path: 'other.js', url: 'https://cdn.example.com/other.js' }];
    expect(AppBundleFetchResponseSchema.safeParse({ bundle, downloads: extra, expires_at: NOW }).success).toBe(false);
    const fileUrl = [{ path: 'index.html', url: 'file:///etc/passwd' }, ...downloads.slice(1)];
    expect(AppBundleFetchResponseSchema.safeParse({ bundle, downloads: fileUrl, expires_at: NOW }).success).toBe(false);
  });
});
