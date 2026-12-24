import type { StudioShot, StudioTimeline } from '@bike4mind/common';

export const PRODUCTION_ASSEMBLE_TOOL_NAME = 'production_assemble';

export const PRODUCTION_STAGES = ['brief', 'shots', 'edit', 'export'] as const;
export type ProductionStage = (typeof PRODUCTION_STAGES)[number];

export const PRODUCTION_STAGE_LABELS: Record<ProductionStage, string> = {
  brief: 'Brief',
  shots: 'Shots',
  edit: 'Edit',
  export: 'Export',
};

/** Where a production opens the first time: Edit once it has clips, Shots once it has shots, else Brief. */
export const defaultStage = (timeline: StudioTimeline, shots: readonly StudioShot[]): ProductionStage =>
  timeline.tracks.some(track => track.clips.length > 0) ? 'edit' : shots.length > 0 ? 'shots' : 'brief';

export type OpenProductionRequest = { id: string; stage: ProductionStage };

// Memory only, for this run of the app: each production reopens at the stage last picked in it.
const remembered = new Map<string, ProductionStage>();
const listeners = new Set<(request: OpenProductionRequest) => void>();
let pending: OpenProductionRequest | null = null;

export const rememberedStage = (id: string): ProductionStage | undefined => remembered.get(id);

export const rememberStage = (id: string, stage: ProductionStage) => {
  remembered.set(id, stage);
};

/**
 * Opens a production at a stage from anywhere (a cut card in a chat, say). Kept until the Productions tab takes it,
 * since that tab may not be mounted yet when the request is made.
 */
export function openProduction(request: OpenProductionRequest) {
  remembered.set(request.id, request.stage);
  pending = request;
  for (const listener of [...listeners]) listener(request);
}

export function onOpenProduction(listener: (request: OpenProductionRequest) => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function takePendingProduction(): OpenProductionRequest | null {
  const request = pending;
  pending = null;
  return request;
}
