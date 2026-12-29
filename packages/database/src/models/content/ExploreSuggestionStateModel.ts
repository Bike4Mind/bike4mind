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
  /** The dismissals in a row that started the pause, so undoing any of them ends it. */
  pausedByArtifactIds?: string[];
}

const ExploreSuggestionStateSchema = new Schema<IExploreSuggestionState>(
  {
    _id: { type: String, required: true },
    dismissedArtifactIds: { type: [String], default: [] },
    dismissedInARow: { type: Number, default: 0, min: 0 },
    pausedUntil: { type: Date },
    pausedByArtifactIds: { type: [String], default: [] },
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
    // In the order they were dismissed.
    const dismissed = { $ifNull: ['$dismissedArtifactIds', []] };
    const pauses = { $gte: ['$dismissedInARow', EXPLORE_SUGGESTION_PAUSE_AFTER - 1] };
    // update-validators-off: an aggregation pipeline update, which Mongoose cannot validate
    const { modifiedCount } = await ExploreSuggestionState.updateOne(
      { _id: userId, dismissedArtifactIds: { $ne: artifactId } },
      [
        {
          $set: {
            dismissedArtifactIds: {
              $concatArrays: [dismissed, [{ $literal: artifactId }]],
            },
            pausedUntil: { $cond: [pauses, pausedUntil, '$pausedUntil'] },
            pausedByArtifactIds: {
              $cond: [
                pauses,
                {
                  $concatArrays: [
                    { $slice: [dismissed, -(EXPLORE_SUGGESTION_PAUSE_AFTER - 1)] },
                    [{ $literal: artifactId }],
                  ],
                },
                { $ifNull: ['$pausedByArtifactIds', []] },
              ],
            },
            dismissedInARow: { $cond: [pauses, 0, { $add: ['$dismissedInARow', 1] }] },
          },
        },
      ],
      { updatePipeline: true }
    );
    return modifiedCount > 0;
  },

  /** Takes a dismissal back, with the pause it was part of. False when there was none. */
  async undoDismiss(userId: string, artifactId: string): Promise<boolean> {
    const startedPause = { $in: [{ $literal: artifactId }, { $ifNull: ['$pausedByArtifactIds', []] }] };
    // update-validators-off: an aggregation pipeline update, which Mongoose cannot validate
    const { modifiedCount } = await ExploreSuggestionState.updateOne(
      { _id: userId, dismissedArtifactIds: artifactId },
      [
        {
          $set: {
            dismissedArtifactIds: {
              // Not $setDifference, which does not keep the order.
              $filter: { input: '$dismissedArtifactIds', cond: { $ne: ['$$this', { $literal: artifactId }] } },
            },
            dismissedInARow: {
              $cond: [
                startedPause,
                EXPLORE_SUGGESTION_PAUSE_AFTER - 1,
                { $max: [0, { $subtract: ['$dismissedInARow', 1] }] },
              ],
            },
            pausedUntil: { $cond: [startedPause, null, '$pausedUntil'] },
            pausedByArtifactIds: { $cond: [startedPause, [], { $ifNull: ['$pausedByArtifactIds', []] }] },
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
