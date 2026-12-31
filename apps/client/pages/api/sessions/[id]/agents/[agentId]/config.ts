import { baseApi } from '@server/middlewares/baseApi';
import { sessionRepository, agentRepository, sessionAgentConfigRepository } from '@bike4mind/database';
import { BadRequestError, NotFoundError } from '@bike4mind/utils';
import { assertSessionAccess } from '@bike4mind/server-utils/utils/sessionAccess';
import { toSessionAgentConfigView } from '@server/agents/toSessionAgentConfigView';
import { requestScheduledWorkAccounts } from '@bike4mind/server-utils/organizations/requestScheduledWorkAccounts';
import { adminRoleWithheldFor } from '@bike4mind/server-utils/auth/apiKeyAdminScope';
import type { ISessionAgentConfigDocument, RepositoryPatch } from '@bike4mind/common';
import { z } from 'zod';

const proactiveMessagingSchema = z.object({
  enabled: z.boolean(),
  activeHours: z.object({
    startHour: z.int().min(0).max(23),
    endHour: z.int().min(0).max(23),
    timezone: z.string().optional(),
  }),
  systemPrompt: z.string().max(2000).optional(),
  minIntervalHours: z.int().min(1).optional(),
});

const updateConfigSchema = z.object({
  proactiveMessaging: proactiveMessagingSchema,
});

/**
 * Re-check session write access right before a config write. The grant lives on the session and
 * the write is to the config, so it cannot share one filter; this narrows the window since
 * assertSessionAccess to the gap before the write, which is left open (not worth a transaction).
 * Matches assertSessionAccess 'write', global-write included.
 */
async function assertStillWritable(
  user: Parameters<typeof sessionRepository.shareable.findUpdateAccessById>[0],
  sessionId: string
) {
  if (!(await sessionRepository.shareable.findUpdateAccessById(user, sessionId, { includeGlobalWrite: true }))) {
    throw new NotFoundError('Session not found');
  }
}

/**
 * Agent-level authz + attachment check, shared by all three verbs below: does the caller have
 * access to the agent itself (owner, user-share, or group-share - the same object-level
 * predicate agents.ts's POST agent-attach handler uses), and is that agent actually attached to
 * this session. Independent
 * of the session-level assertSessionAccess call above each one - that only proves the caller
 * belongs to THIS session, not that they may reach THIS agent's config.
 */
async function assertAgentAttached(
  user: Parameters<typeof agentRepository.shareable.findAccessibleById>[0],
  sessionId: string,
  agentId: string
): Promise<void> {
  const agent = await agentRepository.shareable.findAccessibleById(user, agentId);
  if (!agent) {
    throw new NotFoundError('Agent not found');
  }

  const agentIds = await sessionRepository.getAttachedAgents(sessionId);
  if (!agentIds.includes(agentId)) {
    throw new BadRequestError('Agent is not attached to this session');
  }
}

const handler = baseApi()
  .get(async (req, res) => {
    const { id: sessionId, agentId } = req.query;

    if (typeof sessionId !== 'string' || typeof agentId !== 'string') {
      throw new BadRequestError('Invalid session ID or agent ID');
    }

    await assertSessionAccess(sessionId, req.user!.id);
    await assertAgentAttached(req.user!, sessionId, agentId);

    const config = await sessionAgentConfigRepository.findBySessionAndAgent(sessionId, agentId);

    res.json({ config: config && toSessionAgentConfigView(config) });
  })
  .put(async (req, res) => {
    const { id: sessionId, agentId } = req.query;
    const { proactiveMessaging } = req.body;

    if (typeof sessionId !== 'string' || typeof agentId !== 'string') {
      throw new BadRequestError('Invalid session ID or agent ID');
    }

    const validatedData = updateConfigSchema.parse({ proactiveMessaging });

    await assertSessionAccess(sessionId, req.user!.id, 'write', req.user!.groups ?? []);
    await assertAgentAttached(req.user!, sessionId, agentId);

    const existingConfig = await sessionAgentConfigRepository.findBySessionAndAgent(sessionId, agentId);

    // Stamped with userId: the caller is who the scheduled runs bill, on the account they have selected now.
    // Not resolved when switching off, which must work whatever account is selected.
    const accounts = validatedData.proactiveMessaging.enabled ? await requestScheduledWorkAccounts(req) : {};

    await assertStillWritable(req.user!, sessionId);

    const adminRoleWithheld = adminRoleWithheldFor(req.apiKeyInfo);
    let config;
    if (existingConfig) {
      // Re-stamp userId to the caller on every update: this config's userId is who the
      // proactive-messaging worker later executes and bills as (agentProactiveMessage.ts), so
      // it must always be whoever last authored proactiveMessaging.systemPrompt, never whoever
      // happened to create the row first - otherwise a session write-sharee could rewrite the
      // prompt while leaving it to run under the original owner's identity, keys, and tools.
      // Leaf paths, so the worker's concurrent `proactiveMessaging.lastProactiveMessageAt` stamp is not
      // rewound to the read-time value; omitted optionals are cleared, as a whole-object write would.
      const proactive = validatedData.proactiveMessaging;
      const patch: RepositoryPatch<ISessionAgentConfigDocument> = {
        id: existingConfig.id,
        userId: req.user!.id,
        // Re-stamped with userId: a save replaces the whole prompt and schedule, so the last one decides.
        savedViaApiKey: Boolean(req.apiKeyInfo),
        adminRoleWithheld,
        ...accounts,
      };
      for (const [key, value] of Object.entries(proactive)) {
        patch[`proactiveMessaging.${key}`] = value;
      }
      config = await sessionAgentConfigRepository.update(patch, {
        unset: (['systemPrompt', 'minIntervalHours'] as const)
          .filter(key => proactive[key] === undefined)
          .map(key => `proactiveMessaging.${key}` as const),
      });
    } else {
      // Create new config
      config = await sessionAgentConfigRepository.create({
        sessionId,
        agentId,
        userId: req.user!.id,
        proactiveMessaging: validatedData.proactiveMessaging,
        savedViaApiKey: Boolean(req.apiKeyInfo),
        adminRoleWithheld,
        ...accounts,
      });
    }

    if (!config) {
      throw new BadRequestError('Failed to save config');
    }

    res.json({ config: toSessionAgentConfigView(config) });
  })
  .delete(async (req, res) => {
    const { id: sessionId, agentId } = req.query;

    if (typeof sessionId !== 'string' || typeof agentId !== 'string') {
      throw new BadRequestError('Invalid session ID or agent ID');
    }

    await assertSessionAccess(sessionId, req.user!.id, 'write', req.user!.groups ?? []);
    await assertAgentAttached(req.user!, sessionId, agentId);

    // A write-sharee can delete a config they can't trigger (trigger-proactive-messages.ts only
    // fires configs the caller owns) - intentional: deletion doesn't run anyone else's prompt or
    // spend anyone else's credits, so it doesn't need the same per-owner restriction.
    await assertStillWritable(req.user!, sessionId);
    await sessionAgentConfigRepository.deleteBySessionAndAgent(sessionId, agentId);

    res.json({ success: true });
  });

export default handler;
