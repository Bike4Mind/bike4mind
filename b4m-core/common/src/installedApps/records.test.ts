import { describe, expect, it } from 'vitest';
import { AppBundleFetchResponseSchema, InstallAppRequestSchema } from './api';
import { AppIdSchema } from './appId';
import { APP_BUNDLE_MAX_FILES, AppBundleDescriptorSchema, type AppBundleDescriptor } from './bundle';
import { InstalledAppSchema, type InstalledApp } from './installRecord';
import { AppBundlePathSchema, AppManifestSchema, type AppManifest } from './manifest';

const issuePaths = (result: { error?: { issues: { path: PropertyKey[] }[] } }) =>
  result.error?.issues.map(issue => issue.path.join('.')) ?? [];

const HASH = `sha256:${'a'.repeat(64)}`;
const FILE_HASH = `sha256:${'b'.repeat(64)}`;
const ARTIFACT_ID = '664f1c2b9a1e4d0012ab34cd';
const USER_ID = '507f1f77bcf86cd799439011';
const NOW = '2026-12-02T10:00:00.000Z';
const user = { kind: 'user', user_id: USER_ID } as const;

const manifest: AppManifest = {
  manifest_version: 1,
  api_version: 1,
  name: 'Pomodoro',
  icon: 'img/logo.svg',
  entry: 'index.html',
  capabilities: [{ kind: 'notifications' }, { kind: 'file_system', access: 'read' }],
};

const file = (path: string) => ({ path, size: 10, hash: FILE_HASH, content_type: 'text/plain' });

const bundle: AppBundleDescriptor = {
  format_version: 1,
  hash: HASH,
  artifact_id: ARTIFACT_ID,
  artifact_version: 3,
  manifest,
  files: [file('index.html'), file('img/logo.svg'), file('js/app.js')],
};

const install: InstalledApp = {
  app_id: AppIdSchema.parse('pomodoro'),
  owner_id: USER_ID,
  organization_id: null,
  artifact_id: ARTIFACT_ID,
  artifact_version: 3,
  bundle_hash: HASH,
  name: 'Pomodoro',
  grants: [{ capability: { kind: 'notifications' }, granted_at: NOW, granted_by: user, bundle_hash: HASH }],
  declined: [{ capability: { kind: 'file_system', access: 'read' }, declined_at: NOW, bundle_hash: HASH }],
  status: { state: 'active' },
  created_at: NOW,
  updated_at: NOW,
};

describe('AppBundlePathSchema', () => {
  it.each(['index.html', 'js/app.js', 'sub/page.html', 'my file.css'])('accepts %s', path => {
    expect(AppBundlePathSchema.safeParse(path).success).toBe(true);
  });

  it.each([
    ['', /Too small/],
    ['/index.html', /relative/],
    ['../secret', /relative/],
    ['a/../b', /relative/],
    ['./a', /relative/],
    ['a//b', /relative/],
    ['a/', /relative/],
    ['a\\b', /printable ASCII/],
    ['a?b', /printable ASCII/],
    ['a#b', /printable ASCII/],
    ['a%2e', /printable ASCII/],
    ['caf\u00e9.js', /printable ASCII/],
  ])('rejects %j', (path, message) => {
    const issues = AppBundlePathSchema.safeParse(path).error?.issues ?? [];
    expect(issues.some(issue => issue.path.length === 0 && message.test(issue.message))).toBe(true);
  });
});

describe('AppManifestSchema', () => {
  it('accepts a minimal manifest with no icon or capabilities', () => {
    const minimal = { manifest_version: 1, api_version: 1, name: 'A', entry: 'index.html', capabilities: [] };
    expect(AppManifestSchema.safeParse(minimal).success).toBe(true);
  });

  it.each([
    ['an unknown manifest_version', { ...manifest, manifest_version: 2 }, 'manifest_version'],
    ['api_version 0', { ...manifest, api_version: 0 }, 'api_version'],
    ['a fractional api_version', { ...manifest, api_version: 1.5 }, 'api_version'],
    ['a blank name', { ...manifest, name: '   ' }, 'name'],
    ['an absolute entry', { ...manifest, entry: '/index.html' }, 'entry'],
    [
      'a duplicate capability kind',
      { ...manifest, capabilities: [{ kind: 'tray' }, { kind: 'tray' }] },
      'capabilities',
    ],
  ])('rejects %s at its field', (_label, value, path) => {
    expect(issuePaths(AppManifestSchema.safeParse(value))).toEqual([path]);
  });

  it('strips grant-only fields from a request instead of carrying a scope the user never chose', () => {
    const withScope = { ...manifest, capabilities: [{ kind: 'run_programs', scope: { type: 'unrestricted' } }] };
    expect(AppManifestSchema.parse(withScope).capabilities).toEqual([{ kind: 'run_programs' }]);
  });
});

describe('AppBundleDescriptorSchema', () => {
  it('accepts a consistent bundle', () => {
    expect(AppBundleDescriptorSchema.parse(bundle)).toEqual(bundle);
  });

  it('rejects a bundle missing its entry or icon file', () => {
    const withoutEntry = { ...bundle, files: bundle.files.filter(f => f.path !== 'index.html') };
    const withoutIcon = { ...bundle, files: bundle.files.filter(f => f.path !== 'img/logo.svg') };
    expect(issuePaths(AppBundleDescriptorSchema.safeParse(withoutEntry))).toEqual(['manifest.entry']);
    expect(issuePaths(AppBundleDescriptorSchema.safeParse(withoutIcon))).toEqual(['manifest.icon']);
  });

  it('rejects duplicate paths, too many files, an unknown format and malformed hashes', () => {
    const duplicate = { ...bundle, files: [...bundle.files, file('js/app.js')] };
    expect(issuePaths(AppBundleDescriptorSchema.safeParse(duplicate))).toEqual(['files.3.path']);
    const tooMany = { ...bundle, files: Array.from({ length: APP_BUNDLE_MAX_FILES + 1 }, (_, i) => file(`f${i}`)) };
    expect(issuePaths(AppBundleDescriptorSchema.safeParse(tooMany))).toContain('files');
    expect(issuePaths(AppBundleDescriptorSchema.safeParse({ ...bundle, format_version: 2 }))).toEqual([
      'format_version',
    ]);
    for (const hash of ['a'.repeat(64), `sha256:${'A'.repeat(64)}`, `md5:${'a'.repeat(32)}`]) {
      expect(issuePaths(AppBundleDescriptorSchema.safeParse({ ...bundle, hash }))).toEqual(['hash']);
    }
  });
});

describe('InstalledAppSchema', () => {
  it('accepts personal and organization installs in one shape', () => {
    expect(InstalledAppSchema.parse(install)).toEqual(install);
    expect(InstalledAppSchema.safeParse({ ...install, organization_id: ARTIFACT_ID }).success).toBe(true);
  });

  it('requires organization_id to be present, as null for a personal install', () => {
    const { organization_id: _omitted, ...withoutOrganization } = install;
    expect(issuePaths(InstalledAppSchema.safeParse(withoutOrganization))).toEqual(['organization_id']);
  });

  it('rejects an uppercase ObjectId', () => {
    expect(issuePaths(InstalledAppSchema.safeParse({ ...install, owner_id: USER_ID.toUpperCase() }))).toEqual([
      'owner_id',
    ]);
  });

  it('accepts each status with its actor and reason', () => {
    const statuses = [
      { state: 'active' },
      { state: 'disabled', reason: 'organization_setting', disabled_at: NOW, disabled_by: { kind: 'system' } },
      {
        state: 'disabled',
        reason: 'org_admin_request',
        disabled_at: NOW,
        disabled_by: { kind: 'org_admin', user_id: USER_ID },
      },
      { state: 'revoked', reason: 'user_request', revoked_at: NOW, revoked_by: user },
      { state: 'revoked', reason: 'artifact_deleted', revoked_at: NOW, revoked_by: { kind: 'system' } },
    ];
    for (const status of statuses) {
      expect(InstalledAppSchema.safeParse({ ...install, status }).success).toBe(true);
    }
  });

  it.each([
    ['revoked without an actor', { state: 'revoked', reason: 'user_request', revoked_at: NOW }, 'status.revoked_by'],
    [
      'revoked by a user with no id',
      { state: 'revoked', reason: 'user_request', revoked_at: NOW, revoked_by: { kind: 'user' } },
      'status.revoked_by.user_id',
    ],
    [
      'disabled with an unknown reason',
      { state: 'disabled', reason: 'tired', disabled_at: NOW, disabled_by: user },
      'status.reason',
    ],
    ['an unknown state', { state: 'paused' }, 'status.state'],
  ])('rejects a status %s at its field', (_label, status, path) => {
    expect(issuePaths(InstalledAppSchema.safeParse({ ...install, status }))).toEqual([path]);
  });

  it('records who granted each capability and against which bundle', () => {
    const [grant] = install.grants;
    const { granted_by: _by, ...withoutActor } = grant;
    expect(issuePaths(InstalledAppSchema.safeParse({ ...install, grants: [withoutActor] }))).toEqual([
      'grants.0.granted_by',
    ]);
    const { bundle_hash: _hash, ...withoutBundle } = grant;
    expect(issuePaths(InstalledAppSchema.safeParse({ ...install, grants: [withoutBundle] }))).toEqual([
      'grants.0.bundle_hash',
    ]);
  });

  it('rejects two grants of one kind, and a kind both granted and declined', () => {
    const [grant] = install.grants;
    expect(issuePaths(InstalledAppSchema.safeParse({ ...install, grants: [grant, grant] }))).toEqual(['grants']);
    const declinedGranted = [{ capability: { kind: 'notifications' }, declined_at: NOW, bundle_hash: HASH }];
    expect(issuePaths(InstalledAppSchema.safeParse({ ...install, declined: declinedGranted }))).toEqual(['declined']);
  });

  it('rejects a non-ISO timestamp and an app id that is not a hostname label', () => {
    expect(issuePaths(InstalledAppSchema.safeParse({ ...install, created_at: 'yesterday' }))).toEqual(['created_at']);
    expect(issuePaths(InstalledAppSchema.safeParse({ ...install, app_id: 'Pomodoro' }))).toEqual(['app_id']);
  });
});

describe('InstallAppRequestSchema', () => {
  it('accepts scoped grants', () => {
    const request = {
      artifact_id: ARTIFACT_ID,
      artifact_version: 3,
      grants: [{ kind: 'connectors', connector_ids: ['slack'] }],
    };
    expect(InstallAppRequestSchema.parse(request)).toEqual(request);
  });

  it('requires a pinned version and the scope of a scoped grant', () => {
    expect(issuePaths(InstallAppRequestSchema.safeParse({ artifact_id: ARTIFACT_ID, grants: [] }))).toEqual([
      'artifact_version',
    ]);
    const unscoped = {
      artifact_id: ARTIFACT_ID,
      artifact_version: 3,
      grants: [{ kind: 'file_system', access: 'read' }],
    };
    expect(issuePaths(InstallAppRequestSchema.safeParse(unscoped))).toEqual(['grants.0.roots']);
  });
});

describe('AppBundleFetchResponseSchema', () => {
  const downloads = bundle.files.map(({ path }) => ({ path, url: `https://cdn.example.com/${path}` }));
  const parse = (value: typeof downloads) =>
    AppBundleFetchResponseSchema.safeParse({ bundle, downloads: value, expires_at: NOW });

  it('accepts one https download per bundle file', () => {
    expect(parse(downloads).success).toBe(true);
  });

  it('rejects a missing, extra or repeated download', () => {
    expect(issuePaths(parse(downloads.slice(1)))).toEqual(['downloads']);
    expect(issuePaths(parse([...downloads.slice(1), { path: 'other.js', url: 'https://cdn.example.com/o' }]))).toEqual([
      'downloads',
    ]);
    expect(issuePaths(parse([...downloads.slice(1), downloads[1]]))).toEqual(['downloads']);
    expect(issuePaths(parse([...downloads, downloads[0]]))).toEqual(['downloads']);
  });

  it('rejects plain http and non-web URLs', () => {
    for (const url of ['http://cdn.example.com/index.html', 'file:///etc/passwd']) {
      expect(issuePaths(parse([{ path: 'index.html', url }, ...downloads.slice(1)]))).toEqual(['downloads.0.url']);
    }
  });
});
