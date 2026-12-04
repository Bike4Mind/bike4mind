import type { IMongoDocument } from './common';
import type {
  IStudioComposition,
  StudioCompositionContent,
  StudioReviewStatus,
} from '../../studioComposition/composition';

export type IStudioCompositionDocument = IStudioComposition & IMongoDocument;

/** A composition summary for list views: everything but the shot list and timeline, which can be large. */
export type IStudioCompositionSummary = Omit<IStudioCompositionDocument, 'shots' | 'timeline'>;

/**
 * Owner-scoped persistence for Studio compositions. Every read and write is keyed by (id, userId), so a forged
 * or guessed id for another user's composition behaves exactly like a missing one.
 */
export interface IStudioCompositionRepository {
  createOwned(composition: IStudioComposition): Promise<IStudioCompositionDocument>;
  findOwned(id: string, userId: string): Promise<IStudioCompositionDocument | null>;
  /** Newest-updated first. `filter.reviewStatus` keeps only productions whose review is in that status. */
  listOwned(
    userId: string,
    page: { limit: number; skip: number },
    filter?: { reviewStatus?: StudioReviewStatus }
  ): Promise<IStudioCompositionSummary[]>;
  /** `unset` names content fields to remove, such as `projectId` to unlink a project. */
  updateOwned(
    id: string,
    userId: string,
    patch: Partial<StudioCompositionContent>,
    unset?: ReadonlyArray<keyof StudioCompositionContent>
  ): Promise<IStudioCompositionDocument | null>;
  deleteOwned(id: string, userId: string): Promise<boolean>;
  /** Records the production's Direct notebook without touching `updatedAt`, so an open editor does not reload. */
  setDirectSession(id: string, userId: string, sessionId: string): Promise<void>;
}
