import { Types } from 'mongoose';
import { mcpServerRepository } from '@bike4mind/database/models/ai/McpServerModel';
import { mcpServerResponseSchema } from '@bike4mind/common';
import { z } from 'zod';
import { baseApi } from '@server/middlewares/baseApi';
import type { MCPClient } from '@bike4mind/mcp';
import { BadRequestError, NotFoundError } from '@bike4mind/server-utils/utils/errors';
import { respond } from '@server/utils/respond';
import { assertMcpServerEnabled } from '@server/utils/mcpServerFlag';
import { getSettingsMap, getSettingsValue } from '@bike4mind/utils/settings';
import { adminSettingsRepository } from '@bike4mind/database/models/infra/ops/AdminSettingsModel';
import { encryptEnvVariables, decryptEnvVariables } from '@bike4mind/server-utils/security/tokenEncryption';
import { mcpServerCreateBodySchema } from '@server/validators/mcpServerValidators';
import { assertNoForbiddenMcpEnvKeys } from '@server/utils/mcpEnvValidation';
import { shouldLiveFetchTools, buildMcpToolCacheUpdate } from '@bike4mind/services/llm/tools/mcpToolFetchCache';

// The MCP invoker brings the Lambda client and the local MCP servers, so only a schema fetch loads it.
const loadInvokeMcpHandler = async () =>
  (await import('@bike4mind/server-utils/utils/invokeMcpHandler')).invokeMcpHandler;

// Skip schema refresh if the server was updated within this TTL (avoids unnecessary Lambda calls
// on repeated Settings visits). Schemas are always refreshed after TTL expires to pick up newly
// deployed MCP tools without manual reconnection.
const SCHEMA_REFRESH_TTL_MS = 5 * 60 * 1000;

// The record is written before the connect, so a failed connect still answers with the saved
// server and says why it has no tools, instead of a 400 that reads as "nothing was saved".
const mcpServerCreateResponseSchema = mcpServerResponseSchema.extend({
  connectionError: z.string().optional(),
});

const handler = baseApi()
  .get(async (req, res) => {
    const settings = await getSettingsMap({ adminSettings: adminSettingsRepository });
    const enableMCPServer = getSettingsValue('EnableMCPServer', settings);

    if (!enableMCPServer) {
      return res.json([]);
    }

    const servers = await mcpServerRepository.find({ userId: req.user.id });

    // Refresh schemas for enabled servers whose cache has expired (older than
    // SCHEMA_REFRESH_TTL_MS). A server with no cached schemas is only refetched when it was
    // never fetched, or its empty result has aged past the marker TTL - otherwise a confirmed
    // zero-tool server was refetched on every Settings visit.
    const now = Date.now();
    const serversNeedingSchemas = servers.filter(s => {
      if (!s.enabled) return false;
      const hasCachedSchemas = s.toolSchemas && s.toolSchemas.length > 0;
      if (hasCachedSchemas) {
        const age = now - new Date(s.updatedAt).getTime();
        return age > SCHEMA_REFRESH_TTL_MS;
      }
      return shouldLiveFetchTools(s, now);
    });
    if (serversNeedingSchemas.length > 0) {
      const invokeMcpHandler = await loadInvokeMcpHandler();
      await Promise.all(
        serversNeedingSchemas.map(async server => {
          try {
            const result = await invokeMcpHandler<MCPClient['tools']>({
              envVariables: decryptEnvVariables(server.envVariables, server),
              name: server.name,
              action: 'getTools',
              userId: req.user.id,
            });
            const tools = Array.isArray(result) ? result : [result].flat();
            const fetchedAt = new Date();
            await mcpServerRepository.update(buildMcpToolCacheUpdate(server.id, tools, fetchedAt));
            // Update in-memory for the response
            server.tools = tools.map((tool: { name: string }) => tool.name);
            server.toolSchemas = tools;
            server.toolSchemasFetchedAt = fetchedAt;
          } catch (error) {
            req.logger.warn('MCP tool schema population failed', {
              serverId: server.id,
              serverName: server.name,
              error,
            });
          }
        })
      );
    }

    respond(res, z.array(mcpServerResponseSchema), servers);
  })
  .post(async (req, res) => {
    await assertMcpServerEnabled();
    // Guarded before the findOne below, not just before the write: `name` is part of that
    // filter, and a filter casts too -- an object or array there throws a `CastError` on the
    // route's very first statement.
    const parsedBody = mcpServerCreateBodySchema.safeParse(req.body);
    if (!parsedBody.success) {
      throw new BadRequestError('Invalid request body');
    }
    const { name, envVariables, enabled } = parsedBody.data;
    assertNoForbiddenMcpEnvKeys(envVariables);
    // Loaded before the record is written, so a failed load cannot leave a saved server unfetched.
    const invokeMcpHandler = await loadInvokeMcpHandler();

    let server = await mcpServerRepository.findOne({ name, userId: req.user.id });

    const recordId = server?.id ?? new Types.ObjectId().toHexString();
    const encryptedVars = encryptEnvVariables(envVariables, { userId: req.user.id, name, id: recordId });
    if (server) {
      // New credentials mean the cached "confirmed empty" marker is no longer trustworthy.
      // Clear it before the fetch below so a failed reconnect retries instead of staying empty.
      server = await mcpServerRepository.update(
        {
          id: server.id,
          envVariables: encryptedVars,
          enabled,
        },
        { unset: ['toolSchemasFetchedAt'] }
      );
    } else {
      // `enabled` is optional in the request but `required: true` in the schema, and the two
      // branches differ on what that means: the update above drops `enabled: undefined` from the
      // `$set` and leaves the stored value alone, while a create has to supply one. Defaulting to
      // true here matches what the create used to persist -- an omitted `enabled` reached
      // mongoose as `undefined`, so a request that omitted it failed validation with a 500 rather
      // than creating a disabled server. Nothing was relying on that.
      server = await mcpServerRepository.create({
        ...{ _id: recordId },
        userId: req.user.id,
        name,
        envVariables: encryptedVars,
        enabled: enabled ?? true,
        tools: [],
      });
    }
    let connectionError: string | undefined;
    if (server) {
      try {
        const result = await invokeMcpHandler<MCPClient['tools']>({
          envVariables,
          name: server.name,
          action: 'getTools',
          userId: req.user.id,
        });
        const tools = Array.isArray(result) ? result : [result].flat();
        server = await mcpServerRepository.update(buildMcpToolCacheUpdate(server.id, tools));
      } catch (error) {
        connectionError = error instanceof Error ? error.message : 'Failed to connect to MCP server.';
      }
    }
    if (!server) {
      // Deleted mid-request: update() found nothing to write.
      throw new NotFoundError('MCP Server not found');
    }

    respond(res, mcpServerCreateResponseSchema, { ...server, connectionError });
  });

export default handler;
