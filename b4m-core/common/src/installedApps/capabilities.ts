import { z } from 'zod';
import { hasUniqueKeys } from './primitives';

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

export const AppFileAccessSchema = z.enum(['read', 'read_write']);
export type AppFileAccess = z.infer<typeof AppFileAccessSchema>;

/**
 * A capability as an app's manifest REQUESTS it: the kind, plus the mode the app needs. It names
 * no user resources; those are chosen at consent time and live on the grant.
 *
 * Adding a capability: a variant here and in AppGrantedCapabilitySchema, its tier in
 * APP_CAPABILITY_TIER and its case in appGrantCovers (the compiler flags the last two).
 */
export const AppCapabilityRequestSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('notifications') }),
  z.object({ kind: z.literal('tray') }),
  z.object({ kind: z.literal('global_shortcuts') }),
  z.object({ kind: z.literal('always_on_top') }),
  // Unparameterized on purpose: spend is capped by the server's credit and budget checks, not here.
  z.object({ kind: z.literal('llm') }),
  z.object({ kind: z.literal('connectors') }),
  z.object({ kind: z.literal('run_programs') }),
  z.object({ kind: z.literal('file_system'), access: AppFileAccessSchema }),
]);

export type AppCapabilityRequest = z.infer<typeof AppCapabilityRequestSchema>;
export type AppCapabilityKind = AppCapabilityRequest['kind'];

export const APP_CAPABILITY_KINDS: readonly AppCapabilityKind[] = AppCapabilityRequestSchema.options.map(
  option => option.shape.kind.value
);

/**
 * A folder the user picked for file access. `root_id` is an opaque handle; the absolute path
 * behind it stays on the device that picked it and is never sent to the server, so another
 * device asks the user to pick again.
 */
export const AppFileRootSchema = z.object({
  root_id: z.string().min(1).max(128),
  label: z.string().min(1).max(200),
});

/** How far `run_programs` reaches. Only `unrestricted` exists today; narrower scopes are additive. */
export const AppProgramScopeSchema = z.discriminatedUnion('type', [z.object({ type: z.literal('unrestricted') })]);

/**
 * A capability as the user GRANTED it: the request's kind and mode plus the scope the user chose.
 * Kinds without a scope are identical to their request.
 */
export const AppGrantedCapabilitySchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('notifications') }),
  z.object({ kind: z.literal('tray') }),
  z.object({ kind: z.literal('global_shortcuts') }),
  z.object({ kind: z.literal('always_on_top') }),
  z.object({ kind: z.literal('llm') }),
  z.object({
    kind: z.literal('connectors'),
    connector_ids: z
      .array(z.string().min(1).max(128))
      .min(1)
      .max(100)
      .refine(ids => hasUniqueKeys(ids, id => id), 'Each connector may be granted once'),
  }),
  z.object({ kind: z.literal('run_programs'), scope: AppProgramScopeSchema }),
  z.object({
    kind: z.literal('file_system'),
    access: AppFileAccessSchema,
    roots: z
      .array(AppFileRootSchema)
      .min(1)
      .max(20)
      .refine(roots => hasUniqueKeys(roots, root => root.root_id), 'Each root may be granted once'),
  }),
]);

export type AppGrantedCapability = z.infer<typeof AppGrantedCapabilitySchema>;

const ONE_PER_KIND = 'Each capability kind may appear at most once';

/** A manifest's requested capabilities: at most one per kind. */
export const AppCapabilityRequestSetSchema = z
  .array(AppCapabilityRequestSchema)
  .refine(requests => hasUniqueKeys(requests, request => request.kind), ONE_PER_KIND);

/** A set of granted capabilities: at most one per kind. */
export const AppGrantedCapabilitySetSchema = z
  .array(AppGrantedCapabilitySchema)
  .refine(grants => hasUniqueKeys(grants, grant => grant.kind), ONE_PER_KIND);

export const APP_CAPABILITY_TIER = {
  notifications: 'abilities',
  tray: 'abilities',
  global_shortcuts: 'abilities',
  always_on_top: 'abilities',
  llm: 'abilities',
  connectors: 'abilities',
  run_programs: 'machine',
  file_system: 'machine',
} as const satisfies Record<AppCapabilityKind, AppTier> & Record<AppGrantedCapability['kind'], AppTier>;

const ABILITIES_PRESET: readonly AppCapabilityRequest[] = [
  { kind: 'notifications' },
  { kind: 'tray' },
  { kind: 'global_shortcuts' },
  { kind: 'always_on_top' },
  { kind: 'llm' },
  { kind: 'connectors' },
];

/** Each tier as the capability requests it stands for; each preset contains the one below it. */
export const APP_TIER_PRESETS: Readonly<Record<AppTier, readonly AppCapabilityRequest[]>> = {
  browser: [],
  abilities: ABILITIES_PRESET,
  machine: [...ABILITIES_PRESET, { kind: 'run_programs' }, { kind: 'file_system', access: 'read_write' }],
};

type HasKind = { readonly kind: AppCapabilityKind };

export function appCapabilityTier(capability: HasKind): AppTier {
  return APP_CAPABILITY_TIER[capability.kind];
}

/** The highest tier any capability in the set belongs to; `browser` for an empty set. */
export function highestAppTier(capabilities: readonly HasKind[]): AppTier {
  return capabilities.reduce<AppTier>((highest, capability) => {
    const tier = appCapabilityTier(capability);
    return APP_TIERS.indexOf(tier) > APP_TIERS.indexOf(highest) ? tier : highest;
  }, 'browser');
}

/** Whether `grant` satisfies `request`. Different kinds never cover each other. */
export function appGrantCovers(grant: AppGrantedCapability, request: AppCapabilityRequest): boolean {
  switch (request.kind) {
    case 'notifications':
    case 'tray':
    case 'global_shortcuts':
    case 'always_on_top':
    case 'llm':
    case 'connectors':
    case 'run_programs':
      return grant.kind === request.kind;
    case 'file_system':
      return grant.kind === 'file_system' && (grant.access === 'read_write' || request.access === 'read');
    default: {
      const unhandled: never = request;
      throw new Error(`Unhandled capability kind: ${JSON.stringify(unhandled)}`);
    }
  }
}

/** Whether two requests ask for exactly the same thing (same kind and mode). */
export function appRequestsEqual(a: AppCapabilityRequest, b: AppCapabilityRequest): boolean {
  if (a.kind === 'file_system' && b.kind === 'file_system') return a.access === b.access;
  return a.kind === b.kind;
}

/** The requests no grant covers: what an install or update asks for beyond what is approved. */
export function appRequestsNotGranted(
  granted: readonly AppGrantedCapability[],
  requested: readonly AppCapabilityRequest[]
): AppCapabilityRequest[] {
  return requested.filter(request => !granted.some(grant => appGrantCovers(grant, request)));
}

/** Grants whose kind an update no longer requests; the update removes them. */
export function appGrantsDroppedByUpdate(
  granted: readonly AppGrantedCapability[],
  requested: readonly AppCapabilityRequest[]
): AppGrantedCapability[] {
  return granted.filter(grant => !requested.some(request => request.kind === grant.kind));
}

export type AppUpdateConsent = {
  /** Requests neither granted nor declined in exactly this form before: ask the user. */
  ask: AppCapabilityRequest[];
  /** Machine-tier grants the update keeps: new code runs with them, so the user confirms again. */
  reconfirm: AppGrantedCapability[];
  /** Grants the update no longer requests; removed without asking. */
  dropped: AppGrantedCapability[];
};

/**
 * What moving an install to a bundle requesting `requested` needs from the user. A request the
 * user declined in the same form is not asked again, so a declined machine capability does not
 * re-prompt on every update; a broader or different request is asked.
 */
export function appUpdateConsent(input: {
  granted: readonly AppGrantedCapability[];
  declined: readonly AppCapabilityRequest[];
  requested: readonly AppCapabilityRequest[];
}): AppUpdateConsent {
  const dropped = appGrantsDroppedByUpdate(input.granted, input.requested);
  const kept = input.granted.filter(grant => !dropped.includes(grant));
  return {
    ask: appRequestsNotGranted(kept, input.requested).filter(
      request => !input.declined.some(declined => appRequestsEqual(declined, request))
    ),
    reconfirm: kept.filter(grant => appCapabilityTier(grant) === 'machine'),
    dropped,
  };
}

export function appUpdateRequiresConsent(consent: AppUpdateConsent): boolean {
  return consent.ask.length > 0 || consent.reconfirm.length > 0;
}
