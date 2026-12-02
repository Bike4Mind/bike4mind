import { z } from 'zod';

/**
 * Permission tiers, lowest first. A tier is a name for a preset over capabilities, never a grant
 * in itself: grants are always per capability.
 *  - `browser`: what any web page can do in its own origin. No capabilities, no host APIs.
 *  - `abilities`: host features mediated by the app runtime (notifications, tray, ...).
 *  - `machine`: running programs and reading or writing files. The server only allows it for an
 *    artifact the installer owns or that belongs to their organization.
 */
export const APP_TIERS = ['browser', 'abilities', 'machine'] as const;
export const AppTierSchema = z.enum(APP_TIERS);
export type AppTier = z.infer<typeof AppTierSchema>;

const AppFileAccessSchema = z.enum(['read', 'read_write']);
export type AppFileAccess = z.infer<typeof AppFileAccessSchema>;

/**
 * One capability an app can request and a user can grant. Adding one is additive: a new variant
 * here, its tier in `APP_CAPABILITY_TIER`, and its case in `appCapabilityCovers` (the compiler flags the
 * last two). Parameters narrow a capability; `appCapabilityCovers` defines when a grant satisfies a
 * request of the same kind.
 */
export const AppCapabilitySchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('notifications') }),
  z.object({ kind: z.literal('tray') }),
  z.object({ kind: z.literal('global_shortcuts') }),
  z.object({ kind: z.literal('always_on_top') }),
  z.object({ kind: z.literal('llm') }),
  z.object({ kind: z.literal('connectors') }),
  z.object({ kind: z.literal('run_programs') }),
  z.object({ kind: z.literal('file_system'), access: AppFileAccessSchema }),
]);

export type AppCapability = z.infer<typeof AppCapabilitySchema>;
export type AppCapabilityKind = AppCapability['kind'];
export type AppCapabilityOfKind<K extends AppCapabilityKind> = Extract<AppCapability, { kind: K }>;

export const APP_CAPABILITY_TIER = {
  notifications: 'abilities',
  tray: 'abilities',
  global_shortcuts: 'abilities',
  always_on_top: 'abilities',
  llm: 'abilities',
  connectors: 'abilities',
  run_programs: 'machine',
  file_system: 'machine',
} as const satisfies Record<AppCapabilityKind, AppTier>;

/** A capability set holds at most one entry per kind, so grants and diffs are keyed by kind. */
export const AppCapabilitySetSchema = z
  .array(AppCapabilitySchema)
  .refine(
    capabilities => new Set(capabilities.map(capability => capability.kind)).size === capabilities.length,
    'Each capability kind may appear at most once'
  );

const ABILITIES_PRESET: readonly AppCapability[] = [
  { kind: 'notifications' },
  { kind: 'tray' },
  { kind: 'global_shortcuts' },
  { kind: 'always_on_top' },
  { kind: 'llm' },
  { kind: 'connectors' },
];

/** Each tier as the full capability set it stands for; each preset contains the one below it. */
export const APP_TIER_PRESETS: Readonly<Record<AppTier, readonly AppCapability[]>> = {
  browser: [],
  abilities: ABILITIES_PRESET,
  machine: [...ABILITIES_PRESET, { kind: 'run_programs' }, { kind: 'file_system', access: 'read_write' }],
};

export function appCapabilityTier(capability: AppCapability): AppTier {
  return APP_CAPABILITY_TIER[capability.kind];
}

function tierRank(tier: AppTier): number {
  return APP_TIERS.indexOf(tier);
}

/** The highest tier any capability in the set belongs to; `browser` for an empty set. */
export function highestAppTier(capabilities: readonly AppCapability[]): AppTier {
  return capabilities.reduce<AppTier>((highest, capability) => {
    const tier = appCapabilityTier(capability);
    return tierRank(tier) > tierRank(highest) ? tier : highest;
  }, 'browser');
}

/** Whether `granted` satisfies `requested`. Different kinds never cover each other. */
export function appCapabilityCovers(granted: AppCapability, requested: AppCapability): boolean {
  switch (requested.kind) {
    case 'notifications':
    case 'tray':
    case 'global_shortcuts':
    case 'always_on_top':
    case 'llm':
    case 'connectors':
    case 'run_programs':
      return granted.kind === requested.kind;
    case 'file_system':
      return granted.kind === 'file_system' && (granted.access === 'read_write' || requested.access === 'read');
    default: {
      const unhandled: never = requested;
      throw new Error(`Unhandled capability kind: ${JSON.stringify(unhandled)}`);
    }
  }
}

/**
 * The requested capabilities no granted capability covers: what an install or update asks for
 * beyond what the user already approved. Empty when nothing new is needed.
 */
export function appCapabilitiesNotCovered(
  granted: readonly AppCapability[],
  requested: readonly AppCapability[]
): AppCapability[] {
  return requested.filter(wanted => !granted.some(held => appCapabilityCovers(held, wanted)));
}

/**
 * Whether moving an install to a bundle that requests `requested` must ask the user again.
 * `machine`-tier apps re-ask on every update, since any code change can change what they do on
 * the machine; lower tiers re-ask only when the update requests something not yet granted.
 */
export function appUpdateRequiresConsent(
  granted: readonly AppCapability[],
  requested: readonly AppCapability[]
): boolean {
  return highestAppTier(requested) === 'machine' || appCapabilitiesNotCovered(granted, requested).length > 0;
}
