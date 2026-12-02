import { describe, expect, it } from 'vitest';
import {
  APP_CAPABILITY_TIER,
  APP_TIER_PRESETS,
  AppCapabilitySchema,
  AppCapabilitySetSchema,
  appCapabilitiesNotCovered,
  appCapabilityCovers,
  appUpdateRequiresConsent,
  highestAppTier,
  type AppCapability,
} from './capabilities';

const readFiles: AppCapability = { kind: 'file_system', access: 'read' };
const writeFiles: AppCapability = { kind: 'file_system', access: 'read_write' };

describe('AppCapabilitySchema', () => {
  it('accepts every preset capability', () => {
    for (const capability of APP_TIER_PRESETS.machine) {
      expect(AppCapabilitySchema.parse(capability)).toEqual(capability);
    }
  });

  it('rejects an unknown kind and a missing parameter', () => {
    expect(AppCapabilitySchema.safeParse({ kind: 'camera' }).success).toBe(false);
    expect(AppCapabilitySchema.safeParse({ kind: 'file_system' }).success).toBe(false);
    expect(AppCapabilitySchema.safeParse({ kind: 'file_system', access: 'write' }).success).toBe(false);
  });

  it('allows each kind at most once in a set', () => {
    expect(AppCapabilitySetSchema.safeParse([{ kind: 'tray' }, readFiles]).success).toBe(true);
    expect(AppCapabilitySetSchema.safeParse([readFiles, writeFiles]).success).toBe(false);
  });
});

describe('tier presets', () => {
  it('nest: each preset contains the one below it', () => {
    expect(APP_TIER_PRESETS.browser).toEqual([]);
    expect(APP_TIER_PRESETS.machine).toEqual(expect.arrayContaining([...APP_TIER_PRESETS.abilities]));
    expect(APP_TIER_PRESETS.machine.length).toBeGreaterThan(APP_TIER_PRESETS.abilities.length);
  });

  it('are valid capability sets whose highest tier is their own', () => {
    for (const [tier, preset] of Object.entries(APP_TIER_PRESETS)) {
      expect(AppCapabilitySetSchema.safeParse(preset).success).toBe(true);
      expect(highestAppTier(preset)).toBe(tier);
    }
  });

  it('cover every capability kind', () => {
    const presetKinds = new Set(APP_TIER_PRESETS.machine.map(capability => capability.kind));
    expect([...presetKinds].sort()).toEqual(Object.keys(APP_CAPABILITY_TIER).sort());
  });
});

describe('highestAppTier', () => {
  it('is browser for no capabilities', () => {
    expect(highestAppTier([])).toBe('browser');
  });

  it('is the highest tier present, regardless of order', () => {
    expect(highestAppTier([{ kind: 'llm' }])).toBe('abilities');
    expect(highestAppTier([readFiles, { kind: 'tray' }])).toBe('machine');
    expect(highestAppTier([{ kind: 'tray' }, { kind: 'run_programs' }])).toBe('machine');
  });
});

describe('appCapabilityCovers', () => {
  it('matches parameterless capabilities by kind only', () => {
    expect(appCapabilityCovers({ kind: 'tray' }, { kind: 'tray' })).toBe(true);
    expect(appCapabilityCovers({ kind: 'tray' }, { kind: 'notifications' })).toBe(false);
  });

  it('lets read_write cover read but not the reverse', () => {
    expect(appCapabilityCovers(writeFiles, readFiles)).toBe(true);
    expect(appCapabilityCovers(writeFiles, writeFiles)).toBe(true);
    expect(appCapabilityCovers(readFiles, writeFiles)).toBe(false);
    expect(appCapabilityCovers({ kind: 'run_programs' }, readFiles)).toBe(false);
  });
});

describe('appCapabilitiesNotCovered', () => {
  it('returns nothing when the grants cover the request', () => {
    expect(appCapabilitiesNotCovered([{ kind: 'tray' }, writeFiles], [readFiles, { kind: 'tray' }])).toEqual([]);
  });

  it('returns each requested capability the grants do not cover', () => {
    expect(
      appCapabilitiesNotCovered([readFiles, { kind: 'tray' }], [writeFiles, { kind: 'tray' }, { kind: 'llm' }])
    ).toEqual([writeFiles, { kind: 'llm' }]);
  });

  it('treats a request for nothing as covered', () => {
    expect(appCapabilitiesNotCovered([], [])).toEqual([]);
  });
});

describe('appUpdateRequiresConsent', () => {
  it('skips consent for a lower-tier update that asks for nothing new', () => {
    expect(appUpdateRequiresConsent([{ kind: 'tray' }, { kind: 'llm' }], [{ kind: 'llm' }])).toBe(false);
    expect(appUpdateRequiresConsent([], [])).toBe(false);
  });

  it('asks when a lower-tier update requests a new capability', () => {
    expect(appUpdateRequiresConsent([{ kind: 'tray' }], [{ kind: 'tray' }, { kind: 'notifications' }])).toBe(true);
  });

  it('always asks for a machine-tier update, even with nothing new', () => {
    expect(appUpdateRequiresConsent([writeFiles], [writeFiles])).toBe(true);
  });
});
