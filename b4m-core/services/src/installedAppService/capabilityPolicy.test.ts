import { describe, expect, it } from 'vitest';
import {
  APP_BRIDGE_API_VERSION,
  AppCapabilityDeclineSchema,
  AppCapabilityGrantSchema,
  BadRequestError,
  ForbiddenError,
  type AppGrantedCapability,
  type AppManifest,
} from '@bike4mind/common';
import {
  assertGrantsPermitted,
  installOrganizationId,
  mayGrantMachineCapabilities,
  settleConsent,
} from './capabilityPolicy';

const ME = 'me';
const HASH = `sha256:${'a'.repeat(64)}` as const;
const AT = new Date('2026-12-01T00:00:00.000Z');

const manifest = (capabilities: AppManifest['capabilities']): AppManifest => ({
  manifest_version: 1,
  api_version: APP_BRIDGE_API_VERSION,
  name: 'App',
  entry: 'index.html',
  capabilities,
});

const readRoots = { access: 'read' as const, roots: [{ root_id: 'r', label: 'Docs' }] };

describe('mayGrantMachineCapabilities', () => {
  it.each([
    ['own personal artifact', { userId: ME }, [], true],
    ['own artifact of an organization I left', { userId: ME, organizationId: 'org' }, [], true],
    ["a member organization's artifact", { userId: 'other', organizationId: 'org' }, ['org'], true],
    ["another organization's artifact", { userId: 'other', organizationId: 'org' }, ['mine'], false],
    ["another user's personal artifact", { userId: 'other', organizationId: null }, ['org'], false],
  ])('%s -> %s', (_name, artifact, memberOrgIds, expected) => {
    expect(mayGrantMachineCapabilities(ME, artifact, memberOrgIds)).toBe(expected);
  });
});

describe('assertGrantsPermitted', () => {
  const foreign = { userId: 'other' };

  it('refuses any machine-tier grant on a foreign artifact', () => {
    expect(() => assertGrantsPermitted([{ kind: 'file_system', ...readRoots }], ME, foreign, [])).toThrow(
      ForbiddenError
    );
  });

  it('allows abilities-tier grants on a foreign artifact', () => {
    expect(() => assertGrantsPermitted([{ kind: 'notifications' }, { kind: 'llm' }], ME, foreign, [])).not.toThrow();
  });
});

describe('installOrganizationId', () => {
  it('is the artifact organization only when the caller is a member of it', () => {
    expect(installOrganizationId({ userId: ME, organizationId: 'org' }, ['org'])).toBe('org');
    expect(installOrganizationId({ userId: ME, organizationId: 'org' }, [])).toBeNull();
    expect(installOrganizationId({ userId: ME }, ['org'])).toBeNull();
  });
});

describe('settleConsent', () => {
  const actor = { kind: 'user' as const, user_id: '64a0000000000000000000a1' };

  it('records each grant with its actor and bundle, and every unanswered request as declined', () => {
    const settled = settleConsent({
      grants: [{ kind: 'notifications' }],
      manifest: manifest([{ kind: 'notifications' }, { kind: 'tray' }, { kind: 'file_system', access: 'read' }]),
      actor,
      bundleHash: HASH,
      at: AT,
    });

    expect(settled.grants).toEqual([
      { capability: { kind: 'notifications' }, granted_at: AT.toISOString(), granted_by: actor, bundle_hash: HASH },
    ]);
    expect(settled.declined.map(decline => decline.capability)).toEqual([
      { kind: 'tray' },
      { kind: 'file_system', access: 'read' },
    ]);
    settled.grants.forEach(grant => AppCapabilityGrantSchema.parse(grant));
    settled.declined.forEach(decline => AppCapabilityDeclineSchema.parse(decline));
  });

  it.each<[string, AppGrantedCapability, AppManifest['capabilities']]>([
    ['a capability the manifest does not request', { kind: 'tray' }, [{ kind: 'notifications' }]],
    [
      'a file grant broader than requested',
      { kind: 'file_system', access: 'read_write', roots: readRoots.roots },
      [{ kind: 'file_system', access: 'read' }],
    ],
  ])('answers 400 for %s', (_name, grant, requests) => {
    expect(() =>
      settleConsent({ grants: [grant], manifest: manifest(requests), actor, bundleHash: HASH, at: AT })
    ).toThrow(BadRequestError);
  });

  it('accepts a file grant of exactly the requested access', () => {
    const settled = settleConsent({
      grants: [{ kind: 'file_system', ...readRoots }],
      manifest: manifest([{ kind: 'file_system', access: 'read' }]),
      actor,
      bundleHash: HASH,
      at: AT,
    });
    expect(settled.declined).toEqual([]);
  });
});
