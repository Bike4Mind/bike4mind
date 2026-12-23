/**
 * Hosted MCP release smoke run: publish a private page, widen it to the organization through a confirmation, take a
 * second account's anchored comment, find it in the inbox, republish with edits, reply and resolve, restore, and
 * unpublish. Steps and confirmation modes: ./mcpReleaseSmoke/runMcpReleaseSmoke.ts.
 *
 *   BASE_URL=https://app.example B4M_SMOKE_MCP_KEY=b4m_... B4M_SMOKE_COMMENTER_KEY=b4m_... \
 *     B4M_SMOKE_ORG_ID=<organization id> pnpm --filter @bike4mind/scripts smoke:mcp-release
 *
 * B4M_SMOKE_MCP_KEY: an MCP key with artifacts:publish and a private exposure ceiling, owned by a member of an
 * organization. B4M_SMOKE_COMMENTER_KEY: an API key with artifacts:publish of a second member of that organization. B4M_SMOKE_ORG_ID: that organization's id; both accounts
 * need it as their active organization. The page is published at organization tier under it.
 * Optional: B4M_SMOKE_OWNER_TOKEN (the owner's signed-in access token; approves through the API instead of the confirm
 * page), CONFIRM_TIMEOUT_MS (default 10 minutes), POLL_INTERVAL_MS (default 3 s), REQUEST_TIMEOUT_MS (default 30 s,
 * the longest wait for one HTTP answer). Exit 0 pass, 1 fail, 2 bad config.
 */
import { randomUUID } from 'node:crypto';
import { REQUEST_TIMEOUT_MS, runMcpReleaseSmoke } from './mcpReleaseSmoke/runMcpReleaseSmoke';

const USAGE =
  'Usage: BASE_URL=<url> B4M_SMOKE_MCP_KEY=b4m_... B4M_SMOKE_COMMENTER_KEY=b4m_... B4M_SMOKE_ORG_ID=<id> ' +
  '[B4M_SMOKE_OWNER_TOKEN=] [CONFIRM_TIMEOUT_MS=] [POLL_INTERVAL_MS=] [REQUEST_TIMEOUT_MS=] ' +
  'pnpm --filter @bike4mind/scripts smoke:mcp-release [--help]';

const usage = (msg: string): never => {
  console.error(`${msg}\n${USAGE}`);
  process.exit(2);
};

const MAX_TIMER_MS = 2_147_483_647; // larger setTimeout delays collapse to 1ms

const positiveInt = (name: string, fallback: number): number => {
  const raw = process.env[name];
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 && n <= MAX_TIMER_MS
    ? n
    : usage(`${name} must be a positive integer no greater than ${MAX_TIMER_MS}`);
};

async function main(args: string[]): Promise<void> {
  if (args.length === 1 && (args[0] === '--help' || args[0] === '-h')) {
    console.log(USAGE);
    return;
  }
  if (args.length > 0) usage('Unexpected arguments. Use --help for usage.');

  const baseUrl = process.env.BASE_URL?.replace(/\/+$/, '');
  const mcpKey = process.env.B4M_SMOKE_MCP_KEY;
  const commenterKey = process.env.B4M_SMOKE_COMMENTER_KEY;
  const orgId = process.env.B4M_SMOKE_ORG_ID;
  const ownerToken = process.env.B4M_SMOKE_OWNER_TOKEN || undefined;
  if (!baseUrl) usage('BASE_URL is required');
  if (!URL.canParse(baseUrl!) || !/^https?:$/.test(new URL(baseUrl!).protocol))
    usage('BASE_URL must be an http: or https: URL');
  if (!mcpKey?.startsWith('b4m_')) usage('B4M_SMOKE_MCP_KEY is required and must start with b4m_');
  if (!commenterKey?.startsWith('b4m_')) usage('B4M_SMOKE_COMMENTER_KEY is required and must start with b4m_');
  if (!orgId) usage('B4M_SMOKE_ORG_ID is required');
  if (mcpKey === commenterKey) usage('B4M_SMOKE_COMMENTER_KEY must belong to a second account');

  const nonce = `smoke-${randomUUID().slice(0, 8)}`;
  console.log(`MCP release smoke ${nonce} against ${baseUrl} (${ownerToken ? 'token' : 'interactive'} confirmations)`);

  const result = await runMcpReleaseSmoke(
    {
      baseUrl: baseUrl!,
      mcpKey: mcpKey!,
      commenterKey: commenterKey!,
      orgId: orgId!,
      ownerToken,
      confirmTimeoutMs: positiveInt('CONFIRM_TIMEOUT_MS', 10 * 60_000),
      pollIntervalMs: positiveInt('POLL_INTERVAL_MS', 3_000),
      requestTimeoutMs: positiveInt('REQUEST_TIMEOUT_MS', REQUEST_TIMEOUT_MS),
      nonce,
    },
    { fetch, sleep: ms => new Promise(r => setTimeout(r, ms)), now: Date.now, log: line => console.log(line) }
  );

  if (!result.ok) process.exit(1);
  console.log('PASS all steps');
}

await main(process.argv.slice(2));
