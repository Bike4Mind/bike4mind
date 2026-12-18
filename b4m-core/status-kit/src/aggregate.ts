import type { CheckReport, OverallStatus } from './types';

/**
 * A critical check down is a major outage, any other check down a partial outage, and any degraded
 * check degrades the product. No checks at all is operational: the endpoint answering is the signal.
 */
export function aggregate(reports: readonly Pick<CheckReport, 'status' | 'critical'>[]): OverallStatus {
  let overall: OverallStatus = 'operational';
  for (const report of reports) {
    if (report.status === 'down' && report.critical) return 'major_outage';
    if (report.status === 'down') overall = 'partial_outage';
    else if (report.status === 'degraded' && overall === 'operational') overall = 'degraded';
  }
  return overall;
}
