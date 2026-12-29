import type { Logger } from '@bike4mind/observability';

/**
 * The features a turn reports from inside the service; the host decides what to do with each report. The image ones
 * are for images rendered inside the turn only: an image job is counted when the job ends.
 */
export type TurnUsedFeature =
  'skill_used' | 'data_lake_queried' | 'deep_research' | 'data_lake_created' | 'image_generation' | 'image_edit';

export type OnFeatureUsed = (feature: TurnUsedFeature) => void | Promise<void>;

/**
 * Tells the host a feature was used. Never throws and never waits, so reporting cannot fail or delay the turn;
 * a host whose process may freeze after the turn must await its own pending work.
 */
export function reportFeatureUsed(
  target: { onFeatureUsed?: OnFeatureUsed; logger: Pick<Logger, 'warn'> },
  feature: TurnUsedFeature
): void {
  const { onFeatureUsed, logger } = target;
  if (!onFeatureUsed) return;
  void (async () => onFeatureUsed(feature))().catch((error: unknown) => {
    logger.warn('[feature-used] host callback failed', { feature, error });
  });
}
