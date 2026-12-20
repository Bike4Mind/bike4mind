#!/usr/bin/env tsx

/**
 * Read-only report of the hosted MCP server's usage metrics. Definitions: ./mcpUsage/mcpUsageMetrics.ts; flags:
 * --help. Takes MONGODB_URI from the environment and never prints it.
 */

import { HELP_TEXT, parseReportArgs } from './mcpUsage/reportArgs';
import { buildQueries, collectMcpUsage, REPUBLISH_WINDOW_DAYS, type McpUsageReport } from './mcpUsage/mcpUsageMetrics';

const pct = (n: number) => `${(n * 100).toFixed(1)}%`;

function printReport(r: McpUsageReport) {
  console.log(`Hosted MCP usage, ${r.window.from} to ${r.window.to} (${r.excludedKeys} smoke key(s) left out)\n`);
  console.log('1. Weekly active MCP users (partial: the window covers only part of the week)');
  console.table(r.weeklyActiveUsers);
  console.log('2. Calls per day by tool');
  console.table(r.callsPerDayByTool);
  console.log(
    `3. Republish-after-comment rate: ${pct(r.republishAfterComment.rate)} ` +
      `(comments under ${REPUBLISH_WINDOW_DAYS} days old are notYetDue, not counted)`
  );
  console.table([r.republishAfterComment]);
  const c = r.confirmations;
  console.log(
    `4. MCP confirmations across calling surfaces: approve ${pct(c.approveRate)}, decline ${pct(c.declineRate)} (last ~7 days)`
  );
  console.table([c]);
  console.log('5. Error rate by tool and cause (missing-scope errors split out)');
  console.table(
    r.errorsByTool.map(e => ({
      tool: e.tool,
      calls: e.calls,
      errors: e.errors,
      errorRate: pct(e.errorRate),
      missingScope: pct(e.missingScopeRate),
      causes: Object.entries(e.byCause)
        .map(([cause, n]) => `${cause}=${n}`)
        .join(' '),
    }))
  );
  console.log('6. p95 latency per tool (ms)');
  console.table(r.p95LatencyByTool);
}

async function main() {
  const args = parseReportArgs(process.argv.slice(2));
  if (args.help) {
    console.log(HELP_TEXT);
    return;
  }
  if (args.printQuery) {
    const q = buildQueries(args.window, ['<keys whose rows carry an excluded mcpClient: see excludedKeys>']);
    const printable = { ...q, comments: q.comments(['<pages from mcpPages>']) };
    console.log(JSON.stringify(printable, null, 2));
    return;
  }

  const uri = process.env.MONGODB_URI;
  if (!uri) {
    console.error('[mcp-usage] MONGODB_URI is not set. Use a read-only connection string.');
    process.exit(2);
  }
  // The db-core connectDB: the @bike4mind/database one seeds rows on connect, which a read-only report must not do.
  const { connectDB } = await import('@bike4mind/db-core');
  await connectDB(uri, undefined, { autoIndex: false, autoCreate: false });
  const report = await collectMcpUsage(args.window);
  if (args.json) console.log(JSON.stringify(report, null, 2));
  else printReport(report);
  process.exit(0);
}

main().catch(error => {
  // Only the message: a driver error can echo the connection string.
  console.error(
    '[mcp-usage] failed:',
    error instanceof Error ? error.message.replace(/mongodb(\+srv)?:\/\/\S+/g, '<uri>') : error
  );
  process.exit(1);
});
