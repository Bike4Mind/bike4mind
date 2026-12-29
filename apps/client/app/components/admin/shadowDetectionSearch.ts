import {
  SHADOW_DETECTION_DETECTOR_PARAM,
  SHADOW_DETECTION_VERDICTS,
  SHADOW_DETECTORS,
  type ShadowDetectionListQuery,
  type ShadowDetectionVerdict,
  type ShadowDetector,
} from '@bike4mind/common';

// The page has no free-text search; query is declared only because the list URL state needs it.
export const SHADOW_DETECTION_SEARCH_KEYS = {
  query: 'detectionQuery',
  view: 'detectionView',
  filters: { detector: SHADOW_DETECTION_DETECTOR_PARAM, verdict: 'detectionVerdict' },
} as const;
export const CAMPAIGN_WATCH_SEARCH_PARAM = 'campaignWatch';
export const SHADOW_DETECTION_TAB_PARAMS = [
  SHADOW_DETECTION_SEARCH_KEYS.view,
  ...Object.values(SHADOW_DETECTION_SEARCH_KEYS.filters),
  CAMPAIGN_WATCH_SEARCH_PARAM,
] as const;

export type DetectionsView = 'review' | 'watching' | 'accuracy';

/**
 * The view a Detections URL opens. Review is the default and is never written to the URL. The watch
 * dialog is drawn by the Watching view, so a link that only names a watch opens that view.
 */
export function resolveDetectionsView({
  view,
  watchId,
  canWatch,
}: {
  view: string;
  watchId: unknown;
  canWatch: boolean;
}): DetectionsView {
  if (canWatch && (watchId || view === 'watching')) return 'watching';
  return view === 'accuracy' ? 'accuracy' : 'review';
}

/** The verdict filter value that lists every detection; an absent filter means Unreviewed. */
export const ALL_VERDICTS_FILTER = 'all';

/** `automated` lists records whose latest verdict is the automation grader's. */
export type VerdictFilter = ShadowDetectionVerdict | 'unreviewed' | 'automated' | typeof ALL_VERDICTS_FILTER;

const isDetector = (value: string): value is ShadowDetector => (SHADOW_DETECTORS as readonly string[]).includes(value);
const isVerdict = (value: string): value is ShadowDetectionVerdict =>
  (SHADOW_DETECTION_VERDICTS as readonly string[]).includes(value);

/** Reads the URL filters; an unknown value falls back to the default rather than reaching the API. */
export function readShadowDetectionFilters(filters: Record<string, string>): {
  detector: ShadowDetector | undefined;
  verdict: VerdictFilter;
} {
  const detector = filters.detector ?? '';
  const verdict = filters.verdict ?? '';
  return {
    detector: isDetector(detector) ? detector : undefined,
    verdict: verdict === ALL_VERDICTS_FILTER || verdict === 'automated' || isVerdict(verdict) ? verdict : 'unreviewed',
  };
}

export const toListQuery = (
  detector: ShadowDetector | undefined,
  verdict: VerdictFilter
): ShadowDetectionListQuery => ({
  detector,
  verdict: verdict === ALL_VERDICTS_FILTER ? undefined : verdict,
});
