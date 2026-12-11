import type { CatalogLifecycle } from './deprecationHorizon';
import { DEPRECATED_MODEL_MAP, replacedByOverlayEntries } from './resolveDeprecatedModel';

/**
 * The fallback-chain and configured-pin hygiene check: every model id that
 * names a model which is deprecated, retired, unreachable, or gone entirely.
 * Report only - these surfaces are code and an operator edits them, so nothing
 * here rewrites anything.
 */

/**
 * 'not-invocable': the catalog knows the id but the merged list does not carry
 * it - a metadata-only lifecycle ('discovered', 'unlisted'), or a backend this
 * deployment has no key for - or lists it as disabled. Routing to it fails
 * exactly like 'unknown' does, which is why it is a problem and not a clean
 * bill of health.
 */
export type StaleReferenceProblem = 'deprecated' | 'retired' | 'not-invocable' | 'unknown';

/**
 * Which hardcoded table the reference lives in. Chain keys are reported apart
 * from chain entries on purpose: a chain FOR a dead model is dead weight, while
 * a chain pointing AT one is the outage this check exists to prevent.
 */
export type StaleReferenceSurface =
  | 'fallback-chain'
  | 'fallback-chain-key'
  | 'fallback-default'
  | 'deprecated-model-map'
  | 'replaced-by-overlay'
  // A built-in subagent's hardcoded model choice. Reported apart from its
  // fallbacks for the same reason chain keys are: an agent whose PRIMARY model
  // is unreachable degrades on every single delegation, while a dead fallback
  // only costs the rung.
  | 'agent-model'
  | 'agent-fallback'
  | 'configured-model';

export interface StaleModelReference {
  surface: StaleReferenceSurface;
  /** Which entry of the surface: the chain's key model, or the redirect's source id. */
  key: string;
  referencedId: string;
  problem: StaleReferenceProblem;
}

/** The one model fact this check needs; ModelInfo satisfies it structurally. */
export interface StaleReferenceModel {
  id: string;
  deprecationDate?: string;
  disabled?: boolean;
}

export interface StaleReferenceInput {
  /**
   * The UNFILTERED model view. The picker's deprecation filter must not have run
   * first: a filtered list turns every dead reference into 'unknown' and loses
   * the distinction the report is for.
   */
  models: readonly StaleReferenceModel[];
  /**
   * Catalog lifecycle per model id. Supplies the retired/deprecated distinction
   * ModelInfo cannot express (it carries only deprecationDate) and keeps models
   * the picker already dropped classifiable.
   */
  lifecycles?: ReadonlyMap<string, CatalogLifecycle>;
  /**
   * `FALLBACK_PREFERENCES` from @bike4mind/utils, injected rather than imported:
   * utils depends on this package, so the dependency cannot point the other way.
   */
  fallbackChains?: Readonly<Record<string, readonly string[]>>;
  /** The generic chain findAutomaticFallback uses when a model has no entry. */
  defaultChain?: readonly string[];
  /**
   * Built-in subagent model declarations, keyed by agent name. Injected rather
   * than imported for the same reason as `fallbackChains`: the agent
   * definitions live in @bike4mind/services, which depends on this package.
   *
   * These are hardcoded ids exactly like a fallback chain, and until they were
   * covered here nothing checked them: an agent could name a model the
   * deployment cannot serve and the only evidence was a failed delegation in
   * the user's face.
   */
  agentModels?: Readonly<Record<string, { model?: string; fallbackModels?: readonly string[] }>>;
  /** Admin settings or application-owned pins, keyed by their configuration path. */
  configuredModels?: Readonly<Record<string, string>>;
  now?: Date;
}

const isPast = (calendarDate: string | undefined, now: Date): boolean => {
  if (!calendarDate) return false;
  // Inclusive, matching the picker filter: a model whose date is today is gone.
  return now.getTime() >= new Date(calendarDate + 'T00:00:00Z').getTime();
};

/** One id's verdict, with the per-call lookup built once for a whole scan. */
function referenceClassifier(input: StaleReferenceInput): (referencedId: string) => StaleReferenceProblem | null {
  const now = input.now ?? new Date();
  const byId = new Map(input.models.map(model => [String(model.id), model]));

  return referencedId => {
    const model = byId.get(referencedId);
    const lifecycle = input.lifecycles?.get(referencedId);
    if (!model && !lifecycle) return 'unknown';

    if (lifecycle?.status === 'retired' || isPast(lifecycle?.retirementDate, now)) return 'retired';
    if (
      lifecycle?.status === 'deprecated' ||
      isPast(lifecycle?.deprecationDate, now) ||
      isPast(model?.deprecationDate, now)
    ) {
      return 'deprecated';
    }
    // Known to the catalog but missing from the merged list: invocabilityBlocker
    // kept it out (a status other than 'active', no dispatchable family) or the
    // caller's keys gate it. Either way new traffic cannot reach it. A disabled
    // model stays listed but admission refuses it (services llm/modelAdmission.ts).
    if (!model || model.disabled) return 'not-invocable';
    return null;
  };
}

/**
 * Is this one id safe to point new traffic at? Same verdict the report uses, so
 * a successor an operator accepts cannot be something the report then flags.
 * `fallbackChains` / `defaultChain` are ignored here.
 */
export function classifyModelReference(referencedId: string, input: StaleReferenceInput): StaleReferenceProblem | null {
  return referenceClassifier(input)(referencedId);
}

export function checkStaleModelReferences(input: StaleReferenceInput): StaleModelReference[] {
  const found: StaleModelReference[] = [];
  const classify = referenceClassifier(input);

  const check = (surface: StaleReferenceSurface, key: string, referencedId: string) => {
    const problem = classify(referencedId);
    if (problem) found.push({ surface, key, referencedId, problem });
  };

  const disabledIds = new Set(input.models.filter(m => m.disabled).map(m => m.id));
  for (const [chainKey, chain] of Object.entries(input.fallbackChains ?? {})) {
    // A chain FOR a model switched off on purpose is kept for when it comes back, so its
    // "not callable" verdict is noise. A key that is also sunset is a chain to migrate, and
    // classify() reports retired/deprecated ahead of not-invocable, so that case still lands.
    if (!(disabledIds.has(chainKey) && classify(chainKey) === 'not-invocable')) {
      check('fallback-chain-key', chainKey, chainKey);
    }
    for (const referencedId of chain) check('fallback-chain', chainKey, referencedId);
  }

  for (const referencedId of input.defaultChain ?? []) check('fallback-default', 'default', referencedId);

  for (const [agentName, decl] of Object.entries(input.agentModels ?? {})) {
    if (decl.model) check('agent-model', agentName, decl.model);
    for (const referencedId of decl.fallbackModels ?? []) check('agent-fallback', agentName, referencedId);
  }

  for (const [key, referencedId] of Object.entries(input.configuredModels ?? {})) {
    if (referencedId) check('configured-model', key, referencedId);
  }

  // Only the targets: the keys of a redirect table are dead ids by definition.
  for (const [source, target] of Object.entries(DEPRECATED_MODEL_MAP)) check('deprecated-model-map', source, target);
  for (const [source, target] of replacedByOverlayEntries()) check('replaced-by-overlay', source, target);

  // Stable order so a diff between two runs shows only real movement.
  return found.sort(
    (a, b) =>
      a.surface.localeCompare(b.surface) || a.key.localeCompare(b.key) || a.referencedId.localeCompare(b.referencedId)
  );
}
