import { parseArgs } from 'node:util';
import { SMOKE_MCP_CLIENT, type MetricsWindow } from './mcpUsageMetrics';

export const HELP_TEXT = `report:mcp-usage - hosted MCP usage metrics (read-only)

Usage: MONGODB_URI=<read-only uri> pnpm --filter @bike4mind/scripts report:mcp-usage [flags]

  --days <n>        Window ending now (default 28). Ignored when --from is given.
  --from <date>     Window start, YYYY-MM-DD (UTC).
  --to <date>       Window end, exclusive, YYYY-MM-DD (UTC; default now).
  --include-smoke   Keep the keys smoke:mcp-release used (left out by default).
  --json            Print the report as JSON.
  --print-query     Print the aggregation pipelines and exit; needs no database.
  --help            This text.

Weekly active users, calls per day and latency count hosted /mcp tool calls, by API key or connector,
and leave out tasks/* polling. A week the window covers only in part is marked partial. The
republish-after-comment rate counts other people's comments (thread roots, not replies) on pages
whose owner (the page record's ownerId) works on them through MCP; only the owner's republish
answers one, never an org manager's or admin's. It leaves out comments less than 7 days old, whose
answer window is still open, and counts them as notYetDue. Confirmation decision rates include
MCP confirmations from all calling surfaces. They cover about a week because McpConfirmation
rows are purged 7 days after they expire.`;

export interface ReportArgs {
  help: boolean;
  json: boolean;
  printQuery: boolean;
  window: MetricsWindow;
}

const DAY_MS = 24 * 60 * 60 * 1000;

function utcDate(flag: string, value: string): Date {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new Error(`--${flag} must be YYYY-MM-DD, got "${value}"`);
  const date = new Date(`${value}T00:00:00Z`);
  // Date rolls 2026-02-30 over to March, so round-trip the value to catch a day that does not exist.
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value) {
    throw new Error(`--${flag} is not a real date: "${value}"`);
  }
  return date;
}

export function parseReportArgs(argv: string[], now = new Date()): ReportArgs {
  const { values } = parseArgs({
    args: argv,
    options: {
      days: { type: 'string', default: '28' },
      from: { type: 'string' },
      to: { type: 'string' },
      'include-smoke': { type: 'boolean', default: false },
      json: { type: 'boolean', default: false },
      'print-query': { type: 'boolean', default: false },
      help: { type: 'boolean', default: false },
    },
    strict: true,
  });
  const days = Number(values.days);
  if (!Number.isInteger(days) || days < 1 || days > 90) throw new Error('--days must be a whole number from 1 to 90');
  const to = values.to ? utcDate('to', values.to) : now;
  const from = values.from ? utcDate('from', values.from) : new Date(to.getTime() - days * DAY_MS);
  if (from >= to) throw new Error('--from must be before --to');
  return {
    help: values.help,
    json: values.json,
    printQuery: values['print-query'],
    window: { from, to, excludeMcpClients: values['include-smoke'] ? [] : [SMOKE_MCP_CLIENT] },
  };
}
