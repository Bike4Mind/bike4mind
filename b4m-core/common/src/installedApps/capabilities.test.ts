import { describe, expect, it } from 'vitest';
import {
  APP_CAPABILITY_KINDS,
  APP_CAPABILITY_TIER,
  APP_TIER_PRESETS,
  AppCapabilityRequestSchema,
  AppCapabilityRequestSetSchema,
  AppGrantedCapabilitySchema,
  AppGrantedCapabilitySetSchema,
  appCapabilityTier,
  appGrantCovers,
  appGrantsDroppedByUpdate,
  appRequestsEqual,
  appRequestsNotGranted,
  appUpdateConsent,
  appUpdateRequiresConsent,
  highestAppTier,
  type AppCapabilityRequest,
  type AppGrantedCapability,
} from './capabilities';

const issuePaths = (result: { error?: { issues: { path: PropertyKey[] }[] } }) =>
  result.error?.issues.map(issue => issue.path.join('.')) ?? [];

const readRequest: AppCapabilityRequest = { kind: 'file_system', access: 'read' };
const writeRequest: AppCapabilityRequest = { kind: 'file_system', access: 'read_write' };
const roots = [{ root_id: 'root-1', label: 'Documents' }];
const readGrant: AppGrantedCapability = { kind: 'file_system', access: 'read', roots };
const writeGrant: AppGrantedCapability = { kind: 'file_system', access: 'read_write', roots };
const programsGrant: AppGrantedCapability = { kind: 'run_programs', scope: { type: 'unrestricted' } };
const trayGrant: AppGrantedCapability = { kind: 'tray' };

describe('requests and grants', () => {
  it('cover the same kinds, all with a tier', () => {
    const grantKinds = AppGrantedCapabilitySchema.options.map(option => option.shape.kind.value);
    expect([...grantKinds].sort()).toEqual([...APP_CAPABILITY_KINDS].sort());
    expect(Object.keys(APP_CAPABILITY_TIER).sort()).toEqual([...APP_CAPABILITY_KINDS].sort());
  });

  it('keep scope on the grant only', () => {
    expect(AppCapabilityRequestSchema.parse({ kind: 'file_system', access: 'read', roots })).toEqual(readRequest);
    expect(issuePaths(AppGrantedCapabilitySchema.safeParse(readRequest))).toEqual(['roots']);
    expect(issuePaths(AppGrantedCapabilitySchema.safeParse({ kind: 'run_programs' }))).toEqual(['scope']);
    expect(issuePaths(AppGrantedCapabilitySchema.safeParse({ kind: 'connectors' }))).toEqual(['connector_ids']);
  });

  it('reject an unknown kind and a missing or invalid mode on the discriminator or field', () => {
    expect(issuePaths(AppCapabilityRequestSchema.safeParse({ kind: 'camera' }))).toEqual(['kind']);
    expect(issuePaths(AppCapabilityRequestSchema.safeParse({ kind: 'file_system', access: 'write' }))).toEqual([
      'access',
    ]);
  });

  it('reject empty or duplicate scopes', () => {
    expect(issuePaths(AppGrantedCapabilitySchema.safeParse({ ...readGrant, roots: [] }))).toEqual(['roots']);
    expect(issuePaths(AppGrantedCapabilitySchema.safeParse({ ...readGrant, roots: [...roots, ...roots] }))).toEqual([
      'roots',
    ]);
    const connectors = { kind: 'connectors', connector_ids: ['slack', 'slack'] };
    expect(issuePaths(AppGrantedCapabilitySchema.safeParse(connectors))).toEqual(['connector_ids']);
  });

  it('allow each kind at most once in a set', () => {
    expect(AppCapabilityRequestSetSchema.safeParse([{ kind: 'tray' }, readRequest]).success).toBe(true);
    expect(issuePaths(AppCapabilityRequestSetSchema.safeParse([readRequest, writeRequest]))).toEqual(['']);
    expect(issuePaths(AppGrantedCapabilitySetSchema.safeParse([readGrant, writeGrant]))).toEqual(['']);
  });
});

describe('tier presets', () => {
  it('nest: every lower preset item is in the higher preset', () => {
    expect(APP_TIER_PRESETS.browser).toEqual([]);
    for (const request of APP_TIER_PRESETS.abilities) {
      expect(APP_TIER_PRESETS.machine).toContainEqual(request);
    }
  });

  it('add only capabilities of their own tier', () => {
    const added = APP_TIER_PRESETS.machine.filter(request => !APP_TIER_PRESETS.abilities.includes(request));
    expect(added.map(appCapabilityTier)).toEqual(['machine', 'machine']);
    expect(APP_TIER_PRESETS.abilities.map(appCapabilityTier).every(tier => tier === 'abilities')).toBe(true);
  });

  it('are valid request sets whose highest tier is their own and that cover every kind', () => {
    for (const [tier, preset] of Object.entries(APP_TIER_PRESETS)) {
      expect(AppCapabilityRequestSetSchema.safeParse(preset).success).toBe(true);
      expect(highestAppTier(preset)).toBe(tier);
    }
    expect(APP_TIER_PRESETS.machine.map(request => request.kind).sort()).toEqual([...APP_CAPABILITY_KINDS].sort());
  });
});

describe('highestAppTier', () => {
  it('is browser for no capabilities and the highest tier present otherwise', () => {
    expect(highestAppTier([])).toBe('browser');
    expect(highestAppTier([{ kind: 'llm' }])).toBe('abilities');
    expect(highestAppTier([readRequest, { kind: 'tray' }])).toBe('machine');
    expect(highestAppTier([trayGrant, programsGrant])).toBe('machine');
  });
});

describe('appGrantCovers and appRequestsEqual', () => {
  it('match unscoped kinds by kind, whatever the grant scope', () => {
    expect(appGrantCovers(trayGrant, { kind: 'tray' })).toBe(true);
    expect(appGrantCovers(trayGrant, { kind: 'notifications' })).toBe(false);
    expect(appGrantCovers(programsGrant, { kind: 'run_programs' })).toBe(true);
  });

  it('let read_write cover read but not the reverse', () => {
    expect(appGrantCovers(readGrant, readRequest)).toBe(true);
    expect(appGrantCovers(writeGrant, readRequest)).toBe(true);
    expect(appGrantCovers(writeGrant, writeRequest)).toBe(true);
    expect(appGrantCovers(readGrant, writeRequest)).toBe(false);
    expect(appGrantCovers(programsGrant, readRequest)).toBe(false);
  });

  it('treat requests as equal only with the same kind and mode', () => {
    expect(appRequestsEqual(readRequest, { kind: 'file_system', access: 'read' })).toBe(true);
    expect(appRequestsEqual(readRequest, writeRequest)).toBe(false);
    expect(appRequestsEqual({ kind: 'llm' }, { kind: 'llm' })).toBe(true);
    expect(appRequestsEqual({ kind: 'llm' }, readRequest)).toBe(false);
  });
});

describe('appRequestsNotGranted', () => {
  it('returns each requested capability no grant covers', () => {
    expect(appRequestsNotGranted([trayGrant, writeGrant], [readRequest, { kind: 'tray' }])).toEqual([]);
    expect(appRequestsNotGranted([readGrant, trayGrant], [writeRequest, { kind: 'tray' }, { kind: 'llm' }])).toEqual([
      writeRequest,
      { kind: 'llm' },
    ]);
  });
});

describe('appGrantsDroppedByUpdate', () => {
  it('returns grants whose kind the update no longer requests', () => {
    expect(appGrantsDroppedByUpdate([trayGrant, readGrant], [readRequest])).toEqual([trayGrant]);
    expect(appGrantsDroppedByUpdate([trayGrant], [{ kind: 'tray' }])).toEqual([]);
  });
});

describe('appUpdateConsent', () => {
  it('asks nothing for a lower-tier update that requests nothing new', () => {
    const consent = appUpdateConsent({ granted: [trayGrant], declined: [], requested: [{ kind: 'tray' }] });
    expect(consent).toEqual({ ask: [], reconfirm: [], dropped: [] });
    expect(appUpdateRequiresConsent(consent)).toBe(false);
  });

  it('asks for a new request', () => {
    const consent = appUpdateConsent({
      granted: [trayGrant],
      declined: [],
      requested: [{ kind: 'tray' }, { kind: 'notifications' }],
    });
    expect(consent.ask).toEqual([{ kind: 'notifications' }]);
    expect(appUpdateRequiresConsent(consent)).toBe(true);
  });

  it('reconfirms a kept machine grant on every update', () => {
    const consent = appUpdateConsent({ granted: [writeGrant], declined: [], requested: [writeRequest] });
    expect(consent).toEqual({ ask: [], reconfirm: [writeGrant], dropped: [] });
    expect(appUpdateRequiresConsent(consent)).toBe(true);
  });

  it('does not re-ask a machine request the user declined in the same form', () => {
    const consent = appUpdateConsent({
      granted: [trayGrant],
      declined: [{ kind: 'run_programs' }],
      requested: [{ kind: 'tray' }, { kind: 'run_programs' }],
    });
    expect(consent).toEqual({ ask: [], reconfirm: [], dropped: [] });
    expect(appUpdateRequiresConsent(consent)).toBe(false);
  });

  it('asks again when a declined request comes back broader', () => {
    const consent = appUpdateConsent({ granted: [], declined: [readRequest], requested: [writeRequest] });
    expect(consent.ask).toEqual([writeRequest]);
  });

  it('drops grants the update no longer requests without asking or reconfirming them', () => {
    const consent = appUpdateConsent({ granted: [trayGrant, programsGrant], declined: [], requested: [] });
    expect(consent).toEqual({ ask: [], reconfirm: [], dropped: [trayGrant, programsGrant] });
    expect(appUpdateRequiresConsent(consent)).toBe(false);
  });
});
