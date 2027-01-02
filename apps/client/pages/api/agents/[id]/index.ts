import { Request } from 'express';
import { baseApi } from '@client/server/middlewares/baseApi';
import { assertAgentsReadScope, assertAgentsWriteScope, AGENTS_READ_OR_WRITE_SCOPES } from '@server/agents/agentScopes';
import { assertAgentAccess } from '@server/agents/assertAgentAccess';
import { agentRepository } from '@bike4mind/database';
import { IAgent, IAgentCapabilities, groupShareSchema, userShareSchema } from '@bike4mind/common';
import { BadRequestError } from '@bike4mind/utils';
import { withSpaceReach } from '@bike4mind/server-utils/auth/spaceReach';
import { presentAgentsForViewer } from '@server/agents/presentAgentsForViewer';
import { sharedViaSpaceByAgentId } from '@server/agents/sharedViaSpace';
import { deleteAgent } from '@server/agents/deleteAgent';
import { validateAgentUpdate } from '@server/utils/agentValidation';
import { z } from 'zod';

// The whole body is spread into `agentRepository.update`, i.e. a `$set`, and update payloads cast
// before validators run -- so a wrong-typed value on ANY casting path throws a `CastError` whose
// path is not `_id`, which is a 500 logged at `error` rather than the 404 it answered before.
// This route is not admin-gated (the only check is the ownership test below) and the PUT handler
// has no `try`, so the body is caller-controlled all the way to mongoose.
//
// Strict `z.object`, so every path of `AgentSchema` has to be named here: unknown keys are
// stripped rather than forwarded, which is what keeps an unlisted future schema field from
// reaching a `$set` uncast. That means this list must stay in sync with `AgentSchema` in
// `packages/database/src/models/ai/AgentModel.ts`, and the cost of drift differs by depth: a
// missing *top-level* field merely stops being writable, but a missing *leaf inside a subtree*
// is destructive. mongoose 8.24.1 does not dot-flatten a nested `$set` (verified: `{$set: {
// personality: {tone: 'x'}}}` casts unchanged), so MongoDB replaces the whole subdocument and
// any leaf this schema strips is deleted from the stored document. Every subtree below is
// therefore spelled out leaf for leaf against `AgentSchema`.
//
// The subtrees are spelled out rather than left as `z.record`/`z.unknown` because their leaves
// cast too: a dotted `$set` on `personality.energyLevel` or `tavernStats.xp` hits a String and a
// Number path respectively.
//
// The range checks further down are why a *named* Number path was not enough on its own: they
// read `agentData.temperature < 0 || agentData.temperature > 2`, and both comparisons are false
// for a string, so 'abc' passed them and reached mongoose before this guard existed.
const personalitySchema = z.object({
  majorMotivation: z.string().optional(),
  minorMotivation: z.string().optional(),
  flaw: z.string().optional(),
  quirk: z.string().optional(),
  description: z.string().optional(),
  emotionalIntelligence: z.string().optional(),
  communicationPattern: z.string().optional(),
  memoryStyle: z.string().optional(),
  culturalFlavor: z.string().optional(),
  energyLevel: z.string().optional(),
  humorStyle: z.string().optional(),
  backstoryElement: z.string().optional(),
  problemSolvingApproach: z.string().optional(),
  personalMission: z.string().optional(),
  activeProject: z.string().optional(),
  secretAmbition: z.string().optional(),
  coreValues: z.string().optional(),
  legacyAspiration: z.string().optional(),
  growthChallenge: z.string().optional(),
  personalityComplexity: z.enum(['simple', 'moderate', 'complex', 'maximum']).optional(),
  generationTimestamp: z.string().optional(),
  uniqueId: z.string().optional(),
});

const identitySchema = z.object({
  gender: z.enum(['male', 'female', 'non-binary', 'agender', 'genderfluid', 'other', 'prefer-not-to-say']).optional(),
  pronouns: z
    .object({
      subject: z.string().optional(),
      object: z.string().optional(),
      possessive: z.string().optional(),
      possessiveAdjective: z.string().optional(),
      reflexive: z.string().optional(),
    })
    .optional(),
  customPronouns: z.string().optional(),
});

// Accepts the ISO strings a JSON body carries plus a real Date, and nothing else. The input type
// is constrained before coercion on purpose: bare `z.coerce.date()` runs `new Date(x)` on whatever
// it is given, so `null`, `false` and `0` become the epoch and `true`/`1` become epoch+1ms -- all
// silently valid Dates on a Date path rather than the 400 they should be. `z.date()` alone is not
// the answer either, because it rejects every ISO string, which is the only form a JSON body has.
const dateParamSchema = z.union([z.string(), z.date()]).pipe(z.coerce.date());

const memoryJournalEntrySchema = z.object({
  id: z.string(),
  timestamp: dateParamSchema,
  source: z.enum(['conversation', 'heartbeat', 'consolidation', 'manual']),
  content: z.string().max(500),
  importance: z.number().min(1).max(5),
  tags: z.array(z.string()).optional(),
  relatedEntityIds: z.array(z.string()).optional(),
  expiresAt: dateParamSchema.optional(),
});

const worldMemoryEntrySchema = z.object({
  id: z.string(),
  timestamp: dateParamSchema,
  action: z.enum(['placed', 'removed', 'moved', 'built_room', 'cleared']),
  catalogKey: z.string().optional(),
  description: z.string().max(500),
  floorId: z.string(),
  location: z.object({ col: z.number(), row: z.number() }),
  area: z.object({ width: z.number().optional(), height: z.number().optional() }).optional(),
});

const updateBodySchema = z.object({
  name: z.string().optional(),
  description: z.string().optional(),
  type: z.enum(['persona', 'voice']).optional(),
  provider: z.enum(['elevenlabs']).optional(),
  elevenLabsAgentId: z.string().optional(),
  elevenLabsVoiceId: z.string().optional(),
  firstMessage: z.string().optional(),
  isDefaultVoiceAgent: z.boolean().optional(),
  turnEagerness: z.enum(['patient', 'normal', 'eager']).optional(),
  turnTimeoutSeconds: z.number().int().min(1).max(30).optional(),
  // `userId`, `organizationId` and `isSystem` are deliberately absent, so a body carrying them has
  // them stripped rather than written. They are the scope discriminator, and `AgentSchema`'s
  // pre('validate') hook enforces "exactly one of" -- but that is document middleware, and this
  // route writes through `findOneAndUpdate` without `runValidators`, so nothing checks them here.
  // `userId` is a String path, so `{"userId": ""}` casts cleanly and lands: the agent keeps no
  // owner, and the executor's authz reads `if (stored.userId && stored.userId !== ...) return null`
  // (agentExecutor.ts), which short-circuits on the falsy side by design for system agents. The
  // ownership test below already requires `agent.userId === req.user.id`, so a caller who reaches
  // this point necessarily has `userId` set -- writing any of the three could only ever break the
  // invariant, never establish a valid scope. No caller sends them.
  projectId: z.string().optional(),
  triggerWords: z.unknown().optional(),
  isPublic: z.boolean().optional(),
  // Unlike the `z.unknown()` fields below, `capabilities` has no imperative validator behind it --
  // only a legacy-format conversion, and that branch is guarded by `!Array.isArray`, so an array
  // of objects skips it and reaches mongoose against the `[String]` path, throwing a `CastError`
  // on `capabilities.0`. These are the two shapes the handler accepts: the stored form (an array
  // of JSON blobs, which is what the POST route writes and re-parses) and the legacy object form,
  // which the handler converts to the stored form. Leaves inside the legacy object are not typed
  // further because the conversion stringifies the whole thing into one String element.
  capabilities: z
    .union([
      z.array(z.string()),
      z.object({
        triggerWords: z.array(z.string()).optional(),
        responseStyle: z.string().optional(),
        specialBehaviors: z.array(z.string()).optional(),
      }),
    ])
    .optional(),
  // No `useOwnCredits`: the credit source is fixed when `createAgent` funds the agent, so an
  // update can never flip an agent onto a balance it was not funded with.
  systemPrompt: z.string().optional(),
  lastSystemPromptGeneratedAt: dateParamSchema.optional(),
  // The ten fields below keep the imperative validators in `agentValidation.ts`, which already
  // reject a wrong type with a 400 and additionally bound length and range. `z.unknown()` here
  // means "this key is known, leave it for the validator" rather than "anything goes" -- dropping
  // them from this schema would strip them instead.
  allowedTools: z.unknown().optional(),
  deniedTools: z.unknown().optional(),
  maxIterations: z.unknown().optional(),
  defaultThoroughness: z.unknown().optional(),
  confidenceGateThreshold: z.unknown().optional(),
  confidenceGateMode: z.unknown().optional(),
  confidenceGateSelfReport: z.unknown().optional(),
  defaultVariables: z.unknown().optional(),
  exclusiveMcpServers: z.unknown().optional(),
  fallbackModels: z.unknown().optional(),
  preferredModel: z.string().optional(),
  preferredImageModel: z.string().optional(),
  temperature: z.number().optional(),
  maxTokens: z.number().optional(),
  personality: personalitySchema.optional(),
  visual: z
    .object({
      portraitUrl: z.string().optional(),
      style: z.string().optional(),
      generationPrompt: z.string().optional(),
    })
    .optional(),
  identity: identitySchema.optional(),
  memoryJournal: z.array(memoryJournalEntrySchema).optional(),
  memoryConfig: z
    .object({
      maxEntries: z.number().optional(),
      summarizeThreshold: z.number().optional(),
      lastConsolidatedAt: dateParamSchema.optional(),
    })
    .optional(),
  worldMemory: z.array(worldMemoryEntrySchema).optional(),
  heartbeatConfig: z
    .object({
      enabled: z.boolean().optional(),
      intervalMinutes: z.number().optional(),
      lastHeartbeatAt: dateParamSchema.optional(),
      heartbeatStartedAt: dateParamSchema.optional(),
      mood: z
        .object({
          energy: z.number().min(0).max(100).optional(),
          curiosity: z.number().min(0).max(100).optional(),
          updatedAt: dateParamSchema.optional(),
        })
        .optional(),
    })
    .optional(),
  pendingMessages: z
    .array(
      z.object({
        id: z.string(),
        fromAgentId: z.string(),
        fromAgentName: z.string(),
        // Must stay in sync with pendingMessages text maxlength in packages/database/src/models/ai/AgentModel.ts.
        text: z.string().max(2000),
        threadId: z.string(),
        exchangeNumber: z.number(),
        createdAt: dateParamSchema,
      })
    )
    .optional(),
  conversationCooldowns: z.array(z.object({ otherAgentId: z.string(), cooldownUntil: dateParamSchema })).optional(),
  // `tavernSessionId` is deliberately absent: it must name the owner's own session, so only
  // `AgentRepository.updateTavernSessionId` sets it. See `presentAgentsForViewer`.
  currentFloorId: z.string().optional(),
  tavernStats: z
    .object({
      xp: z.number().optional(),
      questsCompleted: z.number().optional(),
      questsPosted: z.number().optional(),
      reputation: z.number().optional(),
      level: z.number().optional(),
    })
    .optional(),
  // Spread into `AgentSchema` from `ShareableDocumentSchema`.
  isGlobalRead: z.boolean().optional(),
  isGlobalWrite: z.boolean().optional(),
  // `groupShareSchema`/`userShareSchema` from `@bike4mind/common` rather than a local shape: they
  // are the declared contract for these two arrays, and a local copy drifts. The earlier copy did,
  // in two ways that both reached mongoose. Its `extraData: z.record(z.string(), z.unknown())`
  // admitted any key, but the stored path is `{type: Map, of: Mixed}` and mongoose rejects a Map
  // key containing `.` or starting with `$` -- `{"users":[{"extraData":{"a.b":1}}]}` threw
  // `CastError path='users' kind='embedded'` (verified on 8.24.1), a 500 on a caller-supplied key.
  // The canonical `extraData` is a closed object, so such a key is stripped before the `$set`. It
  // also types `permissions` as `z.enum(Permission)` and requires the id, where the copy took any
  // string and made both ids optional; the schema's own `enum` and `required` never fire here,
  // because this route writes through `findOneAndUpdate` without `runValidators`.
  groups: z.array(groupShareSchema).optional(),
  users: z.array(userShareSchema).optional(),
});

// baseApi's scope gate is per route, so it admits either agents scope and each method asserts its own.
const handler = baseApi({ requiredScopes: AGENTS_READ_OR_WRITE_SCOPES })
  .get<Request<{}, {}, {}, { id: string }>>(async (req, res) => {
    assertAgentsReadScope(req);
    const { id } = req.query;

    const agent = await agentRepository.findById(id as string);
    const viewer = await withSpaceReach(req.user!);
    assertAgentAccess(agent, viewer, 'view');

    const [[presented], sharedVia] = await Promise.all([
      presentAgentsForViewer([agent], req.user!.id),
      sharedViaSpaceByAgentId([agent], viewer),
    ]);
    const sharedViaSpace = sharedVia.get(agent.id);

    res.json(sharedViaSpace ? { ...presented, sharedViaSpace } : presented);
  })
  .put(async (req, res) => {
    assertAgentsWriteScope(req);
    const { id } = req.query;

    const parsedBody = updateBodySchema.safeParse(req.body);
    if (!parsedBody.success) {
      throw new BadRequestError('Invalid request body');
    }
    const agentData = parsedBody.data as Partial<IAgent>;

    // Find the agent
    const agent = await agentRepository.findById(id as string);
    assertAgentAccess(agent, req.user!, 'own', "You don't have permission to update this agent");

    // The edit form resubmits the stored models on every save; re-checking an unchanged model against a
    // possibly partial catalog listing would reject a rename when that provider is briefly down.
    if (agentData.preferredModel === agent.preferredModel) delete agentData.preferredModel;
    if (agentData.preferredImageModel === agent.preferredImageModel) delete agentData.preferredImageModel;

    await validateAgentUpdate(agentData, req.user!, undefined, req.logger);

    // Handle capabilities conversion if it's in the old format
    if (
      agentData.capabilities &&
      typeof agentData.capabilities === 'object' &&
      !Array.isArray(agentData.capabilities)
    ) {
      // Convert capabilities object to string array
      const capabilitiesObj = agentData.capabilities as unknown as IAgentCapabilities;
      agentData.capabilities = [
        JSON.stringify({
          triggerWords: capabilitiesObj.triggerWords || agent.triggerWords,
          responseStyle: capabilitiesObj.responseStyle || 'friendly',
          specialBehaviors: capabilitiesObj.specialBehaviors || [],
        }),
      ];
    }

    // Make sure we're passing the ID correctly
    agentData.id = id as string;

    // Return the updated document
    const updatedAgent = await agentRepository.update(agentData, { returnDocument: 'after' });

    if (!updatedAgent) {
      // If the update didn't return a document, fetch the latest
      const refreshedAgent = await agentRepository.findById(id as string);
      return res.json(refreshedAgent);
    }

    res.json(updatedAgent);
  })
  .delete(async (req, res) => {
    assertAgentsWriteScope(req);
    const { id } = req.query;

    // Find the agent
    const agent = await agentRepository.findById(id as string);
    assertAgentAccess(agent, req.user!, 'own', "You don't have permission to delete this agent");

    await deleteAgent(agent, req.user!.id);

    res.status(204).end();
  });

export default handler;
