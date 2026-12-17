import type { StudioShot, StudioTimeline } from '@bike4mind/common';

export const PRODUCTION_STAGES = ['brief', 'shots', 'edit', 'export'] as const;
export type ProductionStage = (typeof PRODUCTION_STAGES)[number];

export const PRODUCTION_STAGE_LABELS: Record<ProductionStage, string> = {
  brief: 'Brief',
  shots: 'Shots',
  edit: 'Edit',
  export: 'Export',
};

export const isProductionStage = (value: unknown): value is ProductionStage =>
  typeof value === 'string' && (PRODUCTION_STAGES as readonly string[]).includes(value);

/** Where a production opens the first time: Edit once it has clips, Shots once it has shots, else Brief. */
export const defaultStage = (timeline: StudioTimeline, shots: readonly StudioShot[]): ProductionStage =>
  timeline.tracks.some(track => track.clips.length > 0) ? 'edit' : shots.length > 0 ? 'shots' : 'brief';

// Memory only, for this page load: each production reopens at the stage last picked in it.
const remembered = new Map<string, ProductionStage>();

export const rememberedStage = (compositionId: string): ProductionStage | undefined => remembered.get(compositionId);

export const rememberStage = (compositionId: string, stage: ProductionStage) => {
  remembered.set(compositionId, stage);
};

/** Test-only reset of the remembered stages. */
export const forgetStages = () => remembered.clear();
