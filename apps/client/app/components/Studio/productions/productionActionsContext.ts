import { createContext } from 'react';
import type { ProductionAction, ProductionActionKind } from '@bike4mind/common';

export type ProductionActions = {
  /** The action in flight; the page locks the editor while it runs. */
  running: ProductionAction | null;
  run: (action: ProductionAction) => Promise<void>;
  creditsFor: (action: ProductionAction) => number | null;
  /** Why no action can start now (Direct is editing, or unsaved edits); set by the editor. */
  blockedReason?: string;
};

/** Names the running action in the editor's lock banner; keep in step with DONE_MESSAGE in useProductionActions.ts. */
export const RUNNING_MESSAGE: Record<ProductionActionKind, string> = {
  regenerate_shot: 'Regenerating a shot',
  animate_shot: 'Animating a shot',
  regenerate_voiceover: 'Regenerating the voiceover',
  change_music: 'Changing the music',
  add_sound_effects: 'Adding sound effects',
};

/** Null hides the one-click action buttons (ProductionActionButton). */
export const ProductionActionsContext = createContext<ProductionActions | null>(null);

export const isSameAction = (a: ProductionAction, b: ProductionAction): boolean =>
  a.kind === b.kind && ('shotId' in a ? a.shotId : undefined) === ('shotId' in b ? b.shotId : undefined);
