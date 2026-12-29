import {
  CHEAP_LANE_METRIC_NAME,
  CHEAP_LANE_METRIC_NAMESPACE,
  type CheapLaneMetricEvent,
  type CheapLaneMetricLimit,
} from '@bike4mind/common';
import { emitMetric } from '../utils/cloudwatch';

/**
 * Counts one cheap-lane event (b4m-core/common/src/cheapLane.ts). Dashboards and alarms key on the dimension
 * names Event, Limit and Stage; keep them stable. Never rejects, so callers fire and forget.
 */
export async function emitCheapLaneMetric(event: CheapLaneMetricEvent, limit: CheapLaneMetricLimit): Promise<void> {
  let stage = 'unknown';
  try {
    // Loaded on use: the deploy config reads SST resources, which a unit test of a lane path does not have.
    stage = (await import('../utils/config')).Config.STAGE ?? stage;
  } catch {
    // The count still matters without a stage.
  }
  await emitMetric(
    CHEAP_LANE_METRIC_NAMESPACE,
    CHEAP_LANE_METRIC_NAME,
    1,
    { Event: event, Limit: limit, Stage: stage },
    'Count'
  );
}
