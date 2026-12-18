import { ApiKeyScope } from '@bike4mind/common';
import { assertApiKeyScope } from '@bike4mind/server-utils/middlewares/apiKeyScopeGate';
import { AGENTS_READ_OR_WRITE_SCOPES } from '@server/agents/agentScopes';
import { asyncHandler } from '@server/middlewares/asyncHandler';
import { baseApi } from '@server/middlewares/baseApi';
import { researchAgentService } from '@bike4mind/services';
import { researchAgentRepository } from '@bike4mind/database';
import * as z from 'zod';

const createBodySchema = z.object({
  name: z.string().min(1),
  description: z.string().min(1),
});

// Research agents are agents: reads take agents:read, creating or deleting takes agents:write.
function assertResearchWriteScope(req: Parameters<typeof assertApiKeyScope>[0]): void {
  assertApiKeyScope(
    req,
    [ApiKeyScope.WRITE_AGENTS, ApiKeyScope.ADMIN],
    'This API key is read-only for agents; agents:write is required',
    { grandfatherLegacyKeys: true }
  );
}

const handler = baseApi({
  requiredScopes: [...AGENTS_READ_OR_WRITE_SCOPES, ApiKeyScope.ADMIN],
  grandfatherLegacyKeys: true,
})
  .get(
    asyncHandler(async (req, res) => {
      const result = await researchAgentService.list(req.user as any, {
        db: {
          researchAgents: researchAgentRepository,
        },
      });

      return res.json(result);
    })
  )
  .post(
    asyncHandler(async (req, res) => {
      assertResearchWriteScope(req);
      const body = createBodySchema.parse(req.body);
      const result = await researchAgentService.create(req.user as any, body, {
        db: {
          researchAgents: researchAgentRepository,
        },
      });

      return res.json(result);
    })
  );

export const config = {
  api: {
    externalResolver: true,
  },
};

export default handler;
