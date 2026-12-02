import { ModelBackend, bedrockFoundationIdOf } from '@bike4mind/common';
import type { IModelDiscoveryStateRepository } from '@bike4mind/common';
import type { ResolvedCatalogRecord } from '@bike4mind/llm-adapters';
import { isTerminal } from './lifecyclePlan';

export interface AbsencePlan {
  /** Models a successful authoritative source listed this run. */
  sighted: string[];
  /** Models missing from a successful authoritative listing of their own backend. */
  missed: string[];
  /**
   * Backends no successful source claimed authority for. Their models are frozen:
   * a failed or partial fetch neither increments nor resets a miss counter, which
   * is what makes a flaky provider degrade to "no new information" rather than
   * "everything from that provider vanished".
   */
  frozenBackends: string[];
  /**
   * Live Bedrock profile ids whose foundation id a covered listing omitted: neither sighted nor
   * missed. Deprecated/retired ones are left out.
   */
  frozenProfileIds: string[];
}

export interface AbsenceInput {
  /** Union of authoritativeFor across the sources that SUCCEEDED this run. */
  coveredBackends: ReadonlySet<string>;
  /** Every model id a PROVIDER reported this run (planCatalogWrites decides that). */
  sightedModelIds: ReadonlySet<string>;
  /** Catalog belief per model, for the backend each one belongs to. */
  base: ReadonlyMap<string, ResolvedCatalogRecord>;
}

/**
 * Phase 2 does the bookkeeping only: sightings reset a streak and misses extend
 * one. No catalog lifecycle transition is derived from absence here - graduation
 * to deprecated after K misses spanning 48h is Phase 4, and it reads these
 * counters rather than recomputing them.
 *
 * The Bedrock listing (`ListFoundationModels`) is authoritative for foundation
 * ids only: a region-prefixed inference profile is never in it, so a profile id
 * is sighted through its foundation id when that was listed, and otherwise left
 * frozen rather than counted as missed. Absence therefore never retires a profile
 * id; its sunset must arrive through a typed lifecycle - the seed catalog, an
 * aggregator feed, or the foundation's own sunset copied by sources/bedrock.ts -
 * not from this listing being silent.
 */
export function planAbsence({ coveredBackends, sightedModelIds, base }: AbsenceInput): AbsencePlan {
  const sighted: string[] = [];
  const missed: string[] = [];
  const frozenProfileIds: string[] = [];
  const seenBackends = new Set<string>();

  for (const [modelId, resolved] of base) {
    const backend = backendOf(resolved);
    if (backend) seenBackends.add(backend);
    if (heardThisRun(modelId, backend, sightedModelIds)) {
      sighted.push(modelId);
      continue;
    }
    if (backend === ModelBackend.Bedrock && bedrockFoundationIdOf(modelId) !== null) {
      // An already-sunset profile id is not a maintenance gap, so it would only bury the real ones.
      if (coveredBackends.has(ModelBackend.Bedrock) && !isTerminal(resolved)) frozenProfileIds.push(modelId);
      continue;
    }
    // Absence is only evidence when someone successfully listed that backend.
    if (backend && coveredBackends.has(backend)) missed.push(modelId);
  }

  // A model a provider reported that the catalog has never held is still a
  // sighting: its state row is what a later miss streak counts against.
  for (const modelId of sightedModelIds) {
    if (!base.has(modelId)) sighted.push(modelId);
  }

  const frozenBackends = [...seenBackends].filter(backend => !coveredBackends.has(backend)).sort();
  return { sighted: sighted.sort(), missed: missed.sort(), frozenBackends, frozenProfileIds: frozenProfileIds.sort() };
}

/**
 * Whether `modelIds` (what the run heard about: listings, sunsets) holds the model by its own id, or a
 * Bedrock profile id by its foundation id, which is the only id Bedrock lists.
 */
export function heardThisRun(
  modelId: string,
  backend: string | null | undefined,
  modelIds: ReadonlySet<string>
): boolean {
  if (modelIds.has(modelId)) return true;
  const foundationId = backend === ModelBackend.Bedrock ? bedrockFoundationIdOf(modelId) : null;
  return foundationId !== null && modelIds.has(foundationId);
}

export async function applyAbsence(
  plan: AbsencePlan,
  repository: Pick<IModelDiscoveryStateRepository, 'recordSighting' | 'recordMiss'>,
  at: Date
): Promise<void> {
  for (const modelId of plan.sighted) await repository.recordSighting(modelId, at);
  for (const modelId of plan.missed) await repository.recordMiss(modelId, at);
}

function backendOf(resolved: ResolvedCatalogRecord): ModelBackend | null {
  const backend = resolved.record.backend;
  return typeof backend === 'string' ? (backend as ModelBackend) : null;
}
