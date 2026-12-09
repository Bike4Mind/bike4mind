import { describe, expect, it } from 'vitest';
import { externalDisagrees } from './opsSignals';

describe('externalDisagrees', () => {
  it('flags a down reading against a working web app and an up reading against a major outage', () => {
    expect(externalDisagrees('down', 'operational')).toBe(true);
    expect(externalDisagrees('down', 'degraded')).toBe(true);
    expect(externalDisagrees('up', 'major_outage')).toBe(true);
  });

  it('stays quiet when they agree, when either side is unknown, or the web app is partly down', () => {
    expect(externalDisagrees('down', 'major_outage')).toBe(false);
    expect(externalDisagrees('down', 'partial_outage')).toBe(false);
    expect(externalDisagrees('up', 'operational')).toBe(false);
    expect(externalDisagrees('up', 'partial_outage')).toBe(false);
    expect(externalDisagrees('unknown', 'major_outage')).toBe(false);
    expect(externalDisagrees('down', null)).toBe(false);
    expect(externalDisagrees('down', 'unknown')).toBe(false);
  });
});
