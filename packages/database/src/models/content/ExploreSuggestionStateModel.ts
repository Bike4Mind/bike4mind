import '../../registerMongoosePlugins';
import mongoose, { Schema, model, type Model } from 'mongoose';

/** Dismissals without a publish in between that pause every suggestion. */
export const EXPLORE_SUGGESTION_PAUSE_AFTER = 3;
export const EXPLORE_SUGGESTION_PAUSE_DAYS = 30;

/** What one account answered to "Ready to share?". Keyed by the user id, so it holds on every device. */
export interface IExploreSuggestionState {
  _id: string;
  /** Artifacts never to suggest again. */
  dismissedArtifactIds: string[];
  dismissedInARow: number;
  pausedUntil?: Date | null;
  /** The dismissal that started the pause, so undoing it ends the pause. */
  pausedByArtifactId?: string | null;
}

const ExploreSuggestionStateSchema = new Schema<IExploreSuggestionState>(
  {
    _id: { type: String, required: true },
    dismissedArtifactIds: { type: [String], default: [] },
    dismissedInARow: { type: Number, default: 0, min: 0 },
    pausedUntil: { type: Date },
    pausedByArtifactId: { type: String },
  },
  { versionKey: false, collection: 'explore_suggestion_states' }
);

export const ExploreSuggestionState: Model<IExploreSuggestionState> =
  (mongoose.models.ExploreSuggestionState as Model<IExploreSuggestionState>) ||
  model<IExploreSuggestionState>('ExploreSuggestionState', ExploreSuggestionStateSchema);

export const exploreSuggestionStateRepository = {
  find(userId: string): Promise<IExploreSuggestionState | null> {
    return ExploreSuggestionState.findById(userId).lean<IExploreSuggestionState>().exec();
  },

  /** False when the artifact was already dismissed, so a second tab does not count it twice. */
  async dismiss(userId: string, artifactId: string, now: Date = new Date()): Promise<boolean> {
    await ExploreSuggestionState.updateOne(
      { _id: userId },
      { $setOnInsert: { dismissedInARow: 0 } },
      { upsert: true, runValidators: true }
    );
    const pausedUntil = new Date(now.getTime() + EXPLORE_SUGGESTION_PAUSE_DAYS * 86_400_000);
    const pauses = { $gte: ['$dismissedInARow', EXPLORE_SUGGESTION_PAUSE_AFTER - 1] };
    // update-validators-off: an aggregation pipeline update, which Mongoose cannot validate
    const { modifiedCount } = await ExploreSuggestionState.updateOne(
      { _id: userId, dismissedArtifactIds: { $ne: artifactId } },
      [
        {
          $set: {
            dismissedArtifactIds: {
              $concatArrays: [{ $ifNull: ['$dismissedArtifactIds', []] }, [{ $literal: artifactId }]],
            },
            pausedUntil: { $cond: [pauses, pausedUntil, '$pausedUntil'] },
            pausedByArtifactId: { $cond: [pauses, { $literal: artifactId }, '$pausedByArtifactId'] },
            dismissedInARow: { $cond: [pauses, 0, { $add: ['$dismissedInARow', 1] }] },
          },
        },
      ],
      { updatePipeline: true }
    );
    return modifiedCount > 0;
  },

  /** Takes a dismissal back, with the pause it started. False when there was none. */
  async undoDismiss(userId: string, artifactId: string): Promise<boolean> {
    const startedPause = { $eq: ['$pausedByArtifactId', { $literal: artifactId }] };
    // update-validators-off: an aggregation pipeline update, which Mongoose cannot validate
    const { modifiedCount } = await ExploreSuggestionState.updateOne(
      { _id: userId, dismissedArtifactIds: artifactId },
      [
        {
          $set: {
            dismissedArtifactIds: { $setDifference: ['$dismissedArtifactIds', [{ $literal: artifactId }]] },
            dismissedInARow: {
              $cond: [
                startedPause,
                EXPLORE_SUGGESTION_PAUSE_AFTER - 1,
                { $max: [0, { $subtract: ['$dismissedInARow', 1] }] },
              ],
            },
            pausedUntil: { $cond: [startedPause, null, '$pausedUntil'] },
            pausedByArtifactId: { $cond: [startedPause, null, '$pausedByArtifactId'] },
          },
        },
      ],
      { updatePipeline: true }
    );
    return modifiedCount > 0;
  },

  /** Publishing a suggestion ends a run of dismissals. */
  async endDismissalRun(userId: string): Promise<void> {
    await ExploreSuggestionState.updateOne({ _id: userId }, { $set: { dismissedInARow: 0 } }, { runValidators: true });
  },
};
