import type { DisplayState, OverallImpact, PublicStatusJson, PublicSummary } from '@bike4mind/common/status';

const STATUS_JSON_INDICATOR: Record<DisplayState, { indicator: OverallImpact; description: string }> = {
  operational: { indicator: 'none', description: 'All systems operational' },
  degraded: { indicator: 'minor', description: 'Degraded performance' },
  partial_outage: { indicator: 'major', description: 'Partial system outage' },
  major_outage: { indicator: 'critical', description: 'Major system outage' },
  unknown: { indicator: 'minor', description: 'Status unknown' },
};

/** Never reads as none while the overall state is unknown. */
export function buildStatusJson(summary: PublicSummary, statusPageUrl: string): PublicStatusJson {
  return {
    page: { name: summary.page.title, url: statusPageUrl, updated_at: summary.generatedAt },
    status: { ...STATUS_JSON_INDICATOR[summary.overall.state] },
  };
}
