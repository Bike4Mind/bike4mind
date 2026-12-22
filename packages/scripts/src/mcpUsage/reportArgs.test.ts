import { describe, expect, it } from 'vitest';
import { SMOKE_MCP_CLIENT } from './mcpUsageMetrics';
import { parseReportArgs } from './reportArgs';

const NOW = new Date('2026-12-18T12:00:00Z');

describe('parseReportArgs', () => {
  it('defaults to the last 28 days with smoke keys left out', () => {
    const { window, json, printQuery } = parseReportArgs([], NOW);
    expect(window).toEqual({
      from: new Date('2026-11-20T12:00:00Z'),
      to: NOW,
      excludeMcpClients: [SMOKE_MCP_CLIENT],
    });
    expect({ json, printQuery }).toEqual({ json: false, printQuery: false });
  });

  it('takes an explicit UTC window and keeps smoke keys on request', () => {
    const { window } = parseReportArgs(['--from', '2026-12-01', '--to', '2026-12-08', '--include-smoke'], NOW);
    expect(window).toEqual({
      from: new Date('2026-12-01T00:00:00Z'),
      to: new Date('2026-12-08T00:00:00Z'),
      excludeMcpClients: [],
    });
  });

  it.each([
    [['--days', '0']],
    [['--days', '91']],
    [['--from', '12/01/2026']],
    [['--from', '2026-02-30']],
    [['--to', '2026-13-01']],
    [['--from', '2026-12-08', '--to', '2026-12-01']],
    [['--unknown']],
  ])('rejects %j', argv => {
    expect(() => parseReportArgs(argv, NOW)).toThrow();
  });
});
