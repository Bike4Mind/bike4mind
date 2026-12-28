import { Logger } from '@bike4mind/observability';
import type { ServerToolExecutors } from '@bike4mind/services';
import { buildDecideExecutor } from '@bike4mind/server-utils/decisions/cliDecideExecutor';
import { executeToolContract } from '@bike4mind/common';
import { checkRateLimit } from '@bike4mind/server-utils/cli/auth';
import { buildWebToolExecutors } from '@bike4mind/server-utils/cli/webToolExecutors';
import { buildSlackToolExecutors } from '@bike4mind/server-utils/integrations/slack/assistant/slackToolExecutors';
import { executeToolWithLogging, toolResultStatus } from '@bike4mind/server-utils/cli/toolsHandler.shared';
import { defineLambdaRoute } from '@workers/cli/defineLambdaRoute';

/**
 * The app-tier tools, run as the calling user: decide and the web tools bill them (cliDecideExecutor,
 * webToolExecutors), the Slack tools read their own Slack link (slackToolExecutors).
 */
const buildExecutors = (logger: Logger): ServerToolExecutors => ({
  decide: buildDecideExecutor(logger),
  ...buildWebToolExecutors(logger),
  ...buildSlackToolExecutors(logger),
});

/**
 * Route logic for CLI server-side tool execution (production & preview). The Lambda
 * entry is tools.handler.ts, which threads the request id in.
 *
 * Contract-driven (executeToolContract): defineLambdaRoute owns request parsing,
 * DB connect, JWT-only auth, the rate limit (via the `rateLimit` option, ordered
 * before validation), and contract validation (a bad body is now a 422, uniform
 * with the rest of the API - it used to be a 400). This handler owns only tool
 * execution. Local dev uses the Next.js route instead:
 * @see apps/client/pages/api/ai/v1/tools.ts
 *
 * All business logic must stay in toolsHandler.shared.ts - this and the Next.js
 * route are thin wrappers only.
 */
export const handleToolRequest = defineLambdaRoute(
  executeToolContract,
  async ({ validated, auth, requestId }) => {
    // executeToolContract is jwtOnly, so auth is always the JWT result.
    const userEmail = auth?.method === 'jwt' ? (auth.user.email ?? undefined) : undefined;

    const logger = new Logger();
    logger.updateMetadata({ requestId });

    const result = await executeToolWithLogging(validated, {
      userId: auth!.userId,
      userEmail,
      logger: {
        info: msg => logger.info(`[CLI_TOOLS] ${msg}`),
        error: (msg, err) => logger.error(`[CLI_TOOLS] ${msg}`, err),
      },
      executors: buildExecutors(logger),
    });

    // Echo request_id in the body so it matches the X-Request-ID header on the
    // result path too (header/body parity).
    return { statusCode: toolResultStatus(result), body: { ...result, request_id: requestId } };
  },
  // Per-user rate limit (100/hour) in its own bucket, so agent/CLI traffic on the
  // same account cannot spend it (tools.contract.ts documents it as dedicated).
  // Runs before validation so a flood of malformed bodies still counts (429 on exceed).
  { rateLimit: ({ auth }) => checkRateLimit(auth!.userId, undefined, { bucket: 'tools' }) }
);
