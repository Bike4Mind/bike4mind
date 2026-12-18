import { describe, it, expect } from 'vitest';
import { STATUS_PAGE_NAMESPACE, STATUS_PAGE_METRICS } from '../statusPageMetricSpecs.js';

// Literals on purpose: a rename orphans the live CloudWatch series and the alarms watching it.
describe('statusPageMetricSpecs', () => {
  it('pins the namespace and metric names emitted to CloudWatch', () => {
    expect(STATUS_PAGE_NAMESPACE).toBe('Lumina5/StatusPage');
    expect(STATUS_PAGE_METRICS).toEqual({
      ExternalCheckAgeSeconds: 'ExternalCheckAgeSeconds',
      PublishSucceeded: 'PublishSucceeded',
      UnacknowledgedImpairments: 'UnacknowledgedImpairments',
    });
  });
});
