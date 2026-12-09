/**
 * The `loop_ticket_*` tools a loop run uses to read and file tickets (loop-linked WorkItems) in its own
 * loop, and to hand them to the same user's loops in its loop's `handoffTargets` (`@bike4mind/server-utils/utils/loopHandoff`). Built per execution, closing over the run's owner and loop, and
 * never added to `b4mTools`, so nothing outside a loop run can be offered them.
 *
 * Like Lattice (`agentExecutor.latticeTools.ts`) the names are appended after profile resolution and the
 * definitions merged into `externalTools`, so an exclusive orchestration profile cannot drop them. The gate
 * (`execution.loopId` + `EnableLoops`) is re-read on every invocation, so a continuation keeps them.
 * Headless loop runs pre-approve them in `startAgentExecution`. Stage rule: `@bike4mind/server-utils/utils/loopTickets`.
 */
import {
  desktopStagesOf,
  LOOP_TICKET_TOOL_NAMES,
  WORK_ITEM_BLOCKERS,
  WORK_ITEM_PRIORITIES,
  WORK_ITEM_STATUSES,
  type ILoop,
  type IWorkItem,
  type IWorkItemHandoff,
  type WorkItemPatch,
  type WorkItemStatus,
} from '@bike4mind/common';
import { agentExecutionRepository, loopEventRepository, loopRepository, workItemRepository } from '@bike4mind/database';
import type { ToolDefinition } from '@bike4mind/services/llm';
import { BadRequestError, NotFoundError } from '@bike4mind/utils';
import { ConflictError } from '@bike4mind/server-utils/utils/errors';
import {
  assertBlockedOnSatisfiable,
  assertCloudRunMayChange,
  makeDueIfReady,
  initialStageHistory,
  priorityPatch,
  ticketMovePatch,
  UNSURE_PREFIX,
  unsureReason,
} from '@bike4mind/server-utils/utils/loopTickets';
import { assertDependenciesUsable } from '@bike4mind/server-utils/utils/workItemDependencies';
import { pushLoopChanged, requestLoopDispatch } from '@bike4mind/server-utils/utils/loopDispatch';
import {
  assertHandoffAllowed,
  fireStageTriggers,
  HANDOFF_NOTE_MAX,
  handoffTicket,
  MAX_HANDOFFS_PER_TICKET,
} from '@bike4mind/server-utils/utils/loopHandoff';
import { Logger } from '@bike4mind/observability';
import {
  validateWorkItemDependencies,
  validateWorkItemDescription,
  validateWorkItemPriority,
  validateWorkItemTitle,
} from '@bike4mind/server-utils/utils/workItemValidation';

/** Cap on tickets one run creates (loop_ticket_create and loop_ticket_split), so a runaway run cannot flood a loop. */
export const MAX_TICKET_CREATES_PER_RUN = 20;
const LIST_DESCRIPTION_CHARS = 500;
const LIST_LIMIT = 100;

/** Same text for another user's loop and a missing one, so a refusal never confirms a foreign loop exists. */
export const LOOP_NOT_FOUND = 'loop not found';
const TICKET_NOT_FOUND = 'ticket not found';
// Only for the best-effort dispatch and push warnings; the tools have no request logger in scope.
const logger = new Logger();
const QUESTION_MAX = 1000;
const SPLIT_MIN = 2;
const SPLIT_MAX = 20;
/** A split child's dependency on an earlier sibling: `$0` is the first child. */
const SIBLING_REF = /^\$(\d+)$/;

interface LoopTicketScope {
  userId: string;
  loopId: string;
  executionId: string;
}

export interface LoopTicketToolContribution {
  loopTicketEnabledTools: readonly string[];
  loopTicketExternalTools: Record<string, ToolDefinition>;
}

/** `loop_ticket_handoff` only on a run of a loop with `handoffTargets`, so the model never sees a tool it cannot use. */
export async function resolveLoopTicketTools({
  loopId,
  loopsEnabled,
  userId,
  executionId,
}: {
  loopId?: string;
  loopsEnabled: boolean;
  userId: string;
  executionId: string;
}): Promise<LoopTicketToolContribution> {
  if (!loopId || !loopsEnabled) return { loopTicketEnabledTools: [], loopTicketExternalTools: {} };
  const tools = buildLoopTicketTools({ userId, loopId, executionId });
  const handsOff = !!(await loopRepository.findByIdAndUserId(loopId, userId))?.handoffTargets?.length;
  const names = handsOff ? LOOP_TICKET_TOOL_NAMES : LOOP_TICKET_TOOL_NAMES.filter(n => n !== 'loop_ticket_handoff');
  return {
    loopTicketEnabledTools: names,
    loopTicketExternalTools: Object.fromEntries(names.map(name => [name, tools[name]])),
  };
}

const summarize = (ticket: IWorkItem, desktopStages: string[] = []) => ({
  id: ticket.id,
  loopId: ticket.loopId,
  title: ticket.title,
  ...(ticket.description && { description: ticket.description.slice(0, LIST_DESCRIPTION_CHARS) }),
  stage: ticket.stage,
  status: ticket.status,
  ...(ticket.statusReason && { statusReason: ticket.statusReason }),
  ...(ticket.blockedOn && { blockedOn: ticket.blockedOn }),
  // Absent: untriaged, waiting for a triage run to set it.
  ...(ticket.priority && { priority: ticket.priority }),
  ...(ticket.epic && { epic: true }),
  dependencies: ticket.dependencies,
  ...(ticket.stage && desktopStages.includes(ticket.stage) && { desktopRunner: true }),
});

const PRIORITY_PARAM = {
  type: 'string',
  enum: [...WORK_ITEM_PRIORITIES],
  description:
    'p0: drop everything, p1: next up, p2: normal, p3: someday. p0 is worked first, p3 last. Without one the ticket waits for a triage run to set it.',
};
const BLOCKED_ON_PARAM = {
  type: 'string',
  enum: [...WORK_ITEM_BLOCKERS],
  description:
    'With status blocked: park the ticket until every listed dependency closes. It then reopens on its own and the owner is not notified. Needs at least one open dependency.',
};

/** Validation and authz errors go back to the model as the tool result; anything else is a real failure. */
export async function asToolResult(run: () => Promise<unknown>): Promise<string> {
  try {
    return JSON.stringify(await run());
  } catch (error) {
    if (error instanceof BadRequestError || error instanceof NotFoundError || error instanceof ConflictError) {
      return `Error: ${error.message}`;
    }
    throw error;
  }
}

export function buildLoopTicketTools({ userId, loopId, executionId }: LoopTicketScope): Record<string, ToolDefinition> {
  /** Counted on the run's execution doc, so the cap holds across executor continuations. */
  const reserveCreates = async (count: number) => {
    if (!(await agentExecutionRepository.reserveLoopTicketCreates(executionId, count, MAX_TICKET_CREATES_PER_RUN))) {
      throw new BadRequestError(`at most ${MAX_TICKET_CREATES_PER_RUN} tickets can be created per run`);
    }
  };

  /** After a ticket write: make the loop due if it has a ready ticket, ask for a dispatch, refresh its open page. */
  const ticketsChanged = async (loop: ILoop) => {
    if (await makeDueIfReady(loop)) await requestLoopDispatch(loop.id, logger);
    await pushLoopChanged(userId, loop.id, logger);
  };

  const ownLoop = async (id: unknown): Promise<ILoop> => {
    const loop = typeof id === 'string' ? await loopRepository.findByIdAndUserId(id, userId) : null;
    if (!loop) throw new NotFoundError(LOOP_NOT_FOUND);
    return loop;
  };

  /** A loop whose tickets this run may change: its own or one on its hand-off list, as for loop_ticket_create. */
  const reachableLoop = async (id: string): Promise<ILoop> => {
    const loop = await ownLoop(id);
    if (loop.id !== loopId && !(await ownLoop(loopId)).handoffTargets?.includes(loop.id)) {
      throw new BadRequestError('only a ticket of this loop or of a loop on its hand-off list can be changed');
    }
    return loop;
  };

  /** A loop whose tickets this run may read: its own, one on its hand-off list, or one it oversees. */
  const readableLoop = async (id: unknown): Promise<ILoop> => {
    const loop = await ownLoop(id);
    if (loop.id === loopId) return loop;
    const runLoop = await ownLoop(loopId);
    if (!runLoop.handoffTargets?.includes(loop.id) && !runLoop.oversees?.includes(loop.id)) {
      throw new BadRequestError(
        "only this loop's tickets, or those of a loop it hands off to or oversees, can be listed"
      );
    }
    return loop;
  };

  /** A run hand-off of a ticket of this run's loop; shared by loop_ticket_handoff and loop_ticket_update. */
  const handOff = async (params: { id?: unknown; loopId?: unknown; stage?: unknown; note?: unknown }) => {
    const ticket = typeof params.id === 'string' ? await workItemRepository.findByIdForUser(params.id, userId) : null;
    if (!ticket?.loopId) throw new NotFoundError(TICKET_NOT_FOUND);
    if (ticket.loopId !== loopId) throw new BadRequestError('only a ticket of this loop can be handed off');
    if (typeof params.loopId !== 'string') throw new BadRequestError('loopId is required');
    const { ticket: moved, capped } = await handoffTicket({
      userId,
      ticketId: ticket.id,
      fromLoopId: loopId,
      toLoopId: params.loopId,
      stage: params.stage,
      by: 'run',
      executionId,
      note: params.note,
      logger,
    });
    if (capped) {
      return {
        handedOff: false,
        note: `Not moved: ${capped}. The ticket is blocked for the owner; do not hand it off again.`,
        ticket: summarize(moved),
      };
    }
    return { handedOff: true, ticket: summarize(moved) };
  };

  const handoff: ToolDefinition = {
    name: 'loop_ticket_handoff',
    implementation: () => ({
      toolFn: async value =>
        asToolResult(() =>
          handOff((value ?? {}) as { id?: unknown; loopId?: unknown; stage?: unknown; note?: unknown })
        ),
      toolSchema: {
        name: 'loop_ticket_handoff',
        description: `Hand a ticket of this loop to another loop on this loop's hand-off list: it leaves this loop and the target loop works it on its next run. It keeps its priority and dependencies; its run count starts over. A ticket that is closed, an epic, blocked for the owner, in a stage the owner's desktop app works, or being worked by another run cannot be handed off. After ${MAX_HANDOFFS_PER_TICKET} run hand-offs a ticket is blocked for the owner instead of moved.`,
        parameters: {
          type: 'object',
          properties: {
            id: { type: 'string', description: 'Id of a ticket in this loop.' },
            loopId: { type: 'string', description: "Target loop: one on this loop's hand-off list." },
            stage: {
              type: 'string',
              description: "One of the target loop's stages except its last. Defaults to its first stage.",
            },
            note: {
              type: 'string',
              description: `What the target loop should know (${HANDOFF_NOTE_MAX.toLocaleString('en-US')} characters max).`,
            },
          },
          required: ['id', 'loopId'],
        },
      },
    }),
  };

  const list: ToolDefinition = {
    name: 'loop_ticket_list',
    implementation: () => ({
      toolFn: async value =>
        asToolResult(async () => {
          const params = (value ?? {}) as { loopId?: string; stage?: string; status?: string };
          const loop = await readableLoop(params.loopId ?? loopId);
          const statusGiven = WORK_ITEM_STATUSES.includes(params.status as WorkItemStatus);
          const tickets = await workItemRepository.listForUser(
            userId,
            {
              loopId: loop.id,
              // Closed tickets only on request, so they don't crowd open work out of the page.
              status: statusGiven
                ? [params.status as WorkItemStatus]
                : WORK_ITEM_STATUSES.filter(status => status !== 'closed'),
            },
            { page: 1, limit: LIST_LIMIT },
            { by: 'createdAt', direction: 'asc' }
          );
          // Counted only for an unfiltered list: the repository has no stage filter to count within.
          const closedOmitted =
            statusGiven || params.stage
              ? 0
              : (
                  await workItemRepository.listForUser(
                    userId,
                    { loopId: loop.id, status: ['closed'] },
                    { page: 1, limit: 1 },
                    { by: 'createdAt', direction: 'asc' }
                  )
                ).total;
          const desktopStages = desktopStagesOf(loop);
          return {
            loopId: loop.id,
            stages: loop.stages,
            ...(desktopStages.length > 0 && { desktopStages }),
            tickets: tickets.data
              .filter(t => !params.stage || t.stage === params.stage)
              .map(t => summarize(t, desktopStages)),
            hasMore: tickets.hasMore,
            ...(closedOmitted > 0 && { closedOmitted }),
          };
        }),
      toolSchema: {
        name: 'loop_ticket_list',
        description:
          "List the tickets of this loop (or, by loopId, of a loop on its hand-off list or one it oversees), with their stage and status. Closed tickets are left out unless you pass status: 'closed'; closedOmitted counts them. Tickets marked desktopRunner sit in a stage the owner's desktop app works: never work, edit or move them.",
        parameters: {
          type: 'object',
          properties: {
            loopId: {
              type: 'string',
              description:
                'Defaults to the loop this run belongs to. Otherwise a loop on its hand-off list or one it oversees.',
            },
            stage: { type: 'string', description: 'Only tickets in this stage.' },
            status: { type: 'string', enum: [...WORK_ITEM_STATUSES], description: 'Only tickets with this status.' },
          },
        },
      },
    }),
  };

  const create: ToolDefinition = {
    name: 'loop_ticket_create',
    implementation: () => ({
      toolFn: async value =>
        asToolResult(async () => {
          const params = (value ?? {}) as {
            title?: unknown;
            description?: unknown;
            loopId?: unknown;
            stage?: unknown;
            dependencies?: unknown;
            status?: unknown;
            reason?: unknown;
            priority?: unknown;
            blockedOn?: unknown;
          };
          const loop = await ownLoop(params.loopId ?? loopId);
          // Filing into another loop is a hand-off: only to this loop's hand-off list, re-read per call.
          const runLoop = loop.id === loopId ? loop : await ownLoop(loopId);
          if (loop.id !== loopId) assertHandoffAllowed(runLoop, loop.id);
          if (params.status !== undefined && !['open', 'blocked'].includes(params.status as string)) {
            throw new BadRequestError('status must be one of: open, blocked');
          }
          const title = validateWorkItemTitle(params.title);
          const description = validateWorkItemDescription(params.description);
          const dependencies = validateWorkItemDependencies(params.dependencies) ?? [];
          await assertDependenciesUsable(userId, dependencies);
          const priority = validateWorkItemPriority(params.priority);
          const move = ticketMovePatch(
            loop,
            undefined,
            {
              stage: params.stage,
              status: params.status as WorkItemStatus | undefined,
              reason: params.reason,
              blockedOn: params.blockedOn,
            },
            loop.id === loopId ? 'run' : 'handoff'
          );
          await assertBlockedOnSatisfiable(userId, dependencies, move.blockedOn);

          await reserveCreates(1);
          const at = new Date();
          const handoff: IWorkItemHandoff | undefined =
            loop.id === loopId
              ? undefined
              : {
                  fromLoopId: runLoop.id,
                  fromLoopName: runLoop.name,
                  toLoopId: loop.id,
                  toLoopName: loop.name,
                  stage: move.stage!,
                  by: 'run',
                  executionId,
                  at,
                };
          let created: IWorkItem;
          try {
            created = await workItemRepository.create({
              userId,
              loopId: loop.id,
              title,
              ...(description ? { description } : {}),
              dependencies,
              stage: move.stage!,
              status: move.status!,
              ...(priority && priorityPatch(priority, 'agent')),
              ...(move.closedAt && { closedAt: move.closedAt }),
              ...(move.statusReason && { statusReason: move.statusReason }),
              ...(move.blockedOn && { blockedOn: move.blockedOn }),
              ...(handoff && { handoffs: [handoff], handoffCount: 1 }),
              ...initialStageHistory(move),
            } as Omit<IWorkItem, 'id' | 'createdAt' | 'updatedAt'>);
          } catch (error) {
            await agentExecutionRepository.releaseLoopTicketCreates(executionId, 1).catch(() => undefined);
            throw error;
          }
          if (handoff) {
            await loopEventRepository
              .recordHandoff({
                userId,
                fromLoop: runLoop,
                toLoop: loop,
                workItemId: created.id,
                ticketTitle: created.title,
                stage: handoff.stage,
                by: 'run',
                executionId,
                at,
              })
              .catch(error => logger.warn(`[Loops] Could not log the hand-off of ticket ${created.id}`, { error }));
            await pushLoopChanged(userId, runLoop.id, logger);
          }
          await ticketsChanged(loop);
          await fireStageTriggers({ userId, ticket: created, loop, logger });
          return summarize(created);
        }),
      toolSchema: {
        name: 'loop_ticket_create',
        description:
          "File a ticket into this loop, or into a loop on this loop's hand-off list (by loopId). A ticket starts in the loop's first stage unless a stage is given; the target loop works it on its next run. To file a step only the owner can do (a decision, credentials, a human-only action), set status blocked with a reason: the owner is notified. To hold a ticket until other tickets close, list them as dependencies and set status blocked with blockedOn dependencies instead: it reopens on its own and the owner is not notified.",
        parameters: {
          type: 'object',
          properties: {
            title: { type: 'string', description: 'Short title (300 characters max).' },
            description: { type: 'string', description: 'What needs doing (10,000 characters max).' },
            loopId: {
              type: 'string',
              description: "Target loop: this one (the default) or one on this loop's hand-off list.",
            },
            stage: { type: 'string', description: "One of the target loop's stages. Defaults to its first stage." },
            status: { type: 'string', enum: ['open', 'blocked'], description: 'Defaults to open.' },
            reason: {
              type: 'string',
              description: 'Required when status is blocked without blockedOn: what the owner needs to do.',
            },
            priority: PRIORITY_PARAM,
            blockedOn: BLOCKED_ON_PARAM,
            dependencies: {
              type: 'array',
              items: { type: 'string' },
              description: 'Ids of tickets that must close before this one is worked.',
            },
          },
          required: ['title'],
        },
      },
    }),
  };

  const update: ToolDefinition = {
    name: 'loop_ticket_update',
    implementation: () => ({
      toolFn: async value =>
        asToolResult(async () => {
          const params = (value ?? {}) as {
            id?: unknown;
            title?: unknown;
            description?: unknown;
            stage?: unknown;
            status?: unknown;
            reason?: unknown;
            loopId?: unknown;
            priority?: unknown;
            blockedOn?: unknown;
            dependencies?: unknown;
          };
          const existing =
            typeof params.id === 'string' ? await workItemRepository.findByIdForUser(params.id, userId) : null;
          // A plain work item (no loopId) is the user's own, not a loop's: it reads as missing here.
          if (!existing?.loopId) throw new NotFoundError(TICKET_NOT_FOUND);

          const movesLoop = params.loopId !== undefined && params.loopId !== existing.loopId;
          if (movesLoop) {
            const extra = Object.entries(params).find(
              ([key, v]) => v !== undefined && !['id', 'loopId', 'stage'].includes(key)
            );
            if (extra) {
              throw new BadRequestError(
                `${extra[0]} cannot change in the same call as a move to another loop; hand off first (loop_ticket_handoff), then update the ticket in its new loop`
              );
            }
            return handOff({ id: existing.id, loopId: params.loopId, stage: params.stage });
          }
          const current = await reachableLoop(existing.loopId);
          // Setting only the priority does not work the ticket, so a triage run may set it in a desktop stage too.
          const onlyPriority = Object.entries(params).every(
            ([key, v]) => v === undefined || ['id', 'priority'].includes(key)
          );
          if (!onlyPriority) assertCloudRunMayChange(current, existing);
          if (!onlyPriority && existing.status === 'in_progress' && existing.executionId !== executionId) {
            throw new ConflictError('the ticket is being worked by another run; change it once that run ends');
          }
          if (params.status !== undefined && !['open', 'blocked', 'closed'].includes(params.status as string)) {
            throw new BadRequestError('status must be one of: open, blocked, closed');
          }

          const dependencies = validateWorkItemDependencies(params.dependencies);
          if (dependencies) await assertDependenciesUsable(userId, dependencies, existing.id);
          const priority = validateWorkItemPriority(params.priority);
          const patch: WorkItemPatch = {
            ...(params.title !== undefined && { title: validateWorkItemTitle(params.title) }),
            ...(params.description !== undefined && { description: validateWorkItemDescription(params.description) }),
            ...(dependencies && { dependencies }),
            ...(priority && priorityPatch(priority, 'agent')),
            ...((params.stage !== undefined || params.status !== undefined || params.blockedOn != null) && {
              ...ticketMovePatch(
                current,
                existing,
                {
                  stage: params.stage,
                  status: params.status as WorkItemStatus | undefined,
                  reason: params.reason,
                  blockedOn: params.blockedOn,
                },
                'run'
              ),
            }),
          };
          await assertBlockedOnSatisfiable(userId, dependencies ?? existing.dependencies, patch.blockedOn);
          // Conditional on the status the patch was computed from, so a concurrent fold is not overwritten.
          const updated = await workItemRepository.updateForUser(existing.id, userId, patch, existing.status);
          if (!updated) throw new ConflictError('ticket changed while saving; list it again and retry');
          await ticketsChanged(current);
          if (updated.stage !== existing.stage)
            await fireStageTriggers({ userId, ticket: updated, loop: current, logger });
          return summarize(updated);
        }),
      toolSchema: {
        name: 'loop_ticket_update',
        description:
          "Change a loop ticket: edit it, set its priority or dependencies, move it to another stage, block it or close it. To pass it to another loop use loop_ticket_handoff. Moving a ticket to the last stage closes it. Block with a reason only for something the owner must do: they are notified. To wait on other tickets, set status blocked with blockedOn dependencies: it reopens on its own when they all close and the owner is not notified. A ticket in a stage the owner's desktop app works cannot be changed.",
        parameters: {
          type: 'object',
          properties: {
            id: { type: 'string', description: 'Ticket id.' },
            title: { type: 'string', description: 'New title (300 characters max).' },
            description: { type: 'string', description: 'New description (10,000 characters max).' },
            stage: { type: 'string', description: "One of the loop's stages." },
            status: { type: 'string', enum: ['open', 'blocked', 'closed'], description: 'New status.' },
            reason: { type: 'string', description: 'Required when status is blocked without blockedOn.' },
            priority: PRIORITY_PARAM,
            blockedOn: BLOCKED_ON_PARAM,
            dependencies: {
              type: 'array',
              items: { type: 'string' },
              description: 'Replaces the ids of tickets that must close before this one is worked.',
            },
            loopId: {
              type: 'string',
              description:
                "Hand the ticket to a loop on this loop's hand-off list (same as loop_ticket_handoff); only id and stage may be sent with it.",
            },
          },
          required: ['id'],
        },
      },
    }),
  };

  const unsure: ToolDefinition = {
    name: 'loop_ticket_unsure',
    implementation: () => ({
      toolFn: async value =>
        asToolResult(async () => {
          const params = (value ?? {}) as { id?: unknown; question?: unknown };
          const question = typeof params.question === 'string' ? params.question.trim().slice(0, QUESTION_MAX) : '';
          if (!question) throw new BadRequestError('question is required');
          const existing =
            typeof params.id === 'string' ? await workItemRepository.findByIdForUser(params.id, userId) : null;
          if (!existing || existing.loopId !== loopId) throw new NotFoundError(TICKET_NOT_FOUND);
          if (existing.status === 'closed') throw new BadRequestError('ticket is closed');
          // A second question would replace the first in the ticket's reason, so answering the first could no
          // longer reopen it. Not an error, so the model does not retry.
          if (existing.status === 'blocked' && existing.statusReason?.startsWith(UNSURE_PREFIX)) {
            return 'This ticket is already waiting on the owner. Their answer reaches your next run; do not ask again.';
          }
          const loop = await ownLoop(loopId);
          assertCloudRunMayChange(loop, existing);

          // Event first: if the ticket write then fails, the question is still in the Log and answerable,
          // instead of a ticket blocked with nothing to resolve it from. An answer landing in the ms between the
          // two writes leaves the ticket parked under a resolved event; the owner then moves it by hand.
          await loopEventRepository.recordUnsure({
            source: 'asked',
            loopId,
            userId,
            executionId,
            workItemId: existing.id,
            ticketTitle: existing.title,
            reason: question,
            requestedAt: new Date(),
          });
          const patch = ticketMovePatch(loop, existing, { status: 'blocked', reason: unsureReason(question) }, 'run');
          const updated = await workItemRepository.updateForUser(existing.id, userId, patch, existing.status);
          // Not an error: the question is already recorded, and a retry would ask it twice.
          if (!updated) return 'Question recorded for the owner. The ticket changed meanwhile, so it was not parked.';
          await ticketsChanged(loop);
          return summarize(updated);
        }),
      toolSchema: {
        name: 'loop_ticket_unsure',
        description:
          'Ask the owner a question when the ticket is ambiguous or needs their decision. Parks the ticket as Unsure until they answer; their answer reaches your next run.',
        parameters: {
          type: 'object',
          properties: {
            id: { type: 'string', description: 'Id of a ticket in this loop.' },
            question: { type: 'string', description: 'What you need the owner to answer (1,000 characters max).' },
          },
          required: ['id', 'question'],
        },
      },
    }),
  };

  const split: ToolDefinition = {
    name: 'loop_ticket_split',
    implementation: () => ({
      toolFn: async value =>
        asToolResult(async () => {
          const params = (value ?? {}) as { id?: unknown; children?: unknown };
          const existing =
            typeof params.id === 'string' ? await workItemRepository.findByIdForUser(params.id, userId) : null;
          if (!existing?.loopId) throw new NotFoundError(TICKET_NOT_FOUND);
          const loop = await reachableLoop(existing.loopId);
          assertCloudRunMayChange(loop, existing);
          if (existing.status !== 'open' || existing.epic)
            throw new BadRequestError('only an open, unsplit ticket can be split');
          const raw = params.children;
          if (!Array.isArray(raw) || raw.length < SPLIT_MIN || raw.length > SPLIT_MAX) {
            throw new BadRequestError(`children must be an array of ${SPLIT_MIN} to ${SPLIT_MAX} tickets`);
          }

          // Every child is checked before anything is written.
          const children = raw.map((entry: unknown, index) => {
            const child = (entry && typeof entry === 'object' ? entry : {}) as Record<string, unknown>;
            const priority = validateWorkItemPriority(child.priority);
            if (!priority) throw new BadRequestError(`children[${index}].priority is required`);
            const refs = Array.isArray(child.dependencies) ? (child.dependencies as unknown[]) : [];
            const isSibling = (dep: unknown) => typeof dep === 'string' && SIBLING_REF.test(dep);
            const siblings = refs.filter(isSibling).map(dep => {
              const sibling = Number(SIBLING_REF.exec(dep as string)![1]);
              if (sibling >= index) throw new BadRequestError(`children[${index}] can only depend on earlier children`);
              return sibling;
            });
            const dependencies =
              validateWorkItemDependencies(
                Array.isArray(child.dependencies) ? refs.filter(dep => !isSibling(dep)) : child.dependencies
              ) ?? [];
            const move = ticketMovePatch(loop, undefined, { stage: child.stage }, 'run');
            // A child placed in the last stage would be closed on arrival, so the epic's split would mean nothing.
            if (move.status === 'closed') {
              throw new BadRequestError(`children[${index}] cannot start in the last stage`);
            }
            return {
              title: validateWorkItemTitle(child.title),
              description: validateWorkItemDescription(child.description),
              stage: move.stage!,
              history: initialStageHistory(move),
              priority,
              siblings,
              // The epic's own dependencies still hold for the work it is split into.
              external: [...new Set([...existing.dependencies, ...dependencies])],
            };
          });
          // With the epic's id, so a child cannot depend on the epic it unblocks (directly or through another ticket).
          await assertDependenciesUsable(userId, [...new Set(children.flatMap(child => child.external))], existing.id);

          await reserveCreates(children.length);
          const ids: string[] = [];
          const now = new Date();
          try {
            for (const child of children) {
              const created = await workItemRepository.create({
                userId,
                loopId: loop.id,
                title: child.title,
                ...(child.description ? { description: child.description } : {}),
                dependencies: [...child.external, ...child.siblings.map(sibling => ids[sibling])],
                stage: child.stage,
                status: 'open',
                ...priorityPatch(child.priority, 'agent', now),
                ...child.history,
              } as Omit<IWorkItem, 'id' | 'createdAt' | 'updatedAt'>);
              ids.push(created.id);
            }
            // Conditional on 'open', so a ticket a fold or the owner changed meanwhile is not turned into an epic.
            const epic = await workItemRepository.updateForUser(
              existing.id,
              userId,
              {
                status: 'blocked',
                blockedOn: 'dependencies',
                dependencies: ids,
                epic: true,
                statusReason: `Epic: waiting on ${ids.length} child tickets`,
                ...priorityPatch(null, 'agent'),
              },
              'open'
            );
            if (!epic) throw new ConflictError('ticket changed while splitting; list it again and retry');
            await makeDueIfReady(loop);
            for (const id of ids) {
              const child = await workItemRepository.findByIdForUser(id, userId);
              if (child) await fireStageTriggers({ userId, ticket: child, loop, logger });
            }
            return { epic: summarize(epic), children: ids };
          } catch (error) {
            // Not a transaction; a crash between the creates and the epic write leaves the children behind.
            // Best effort, so a failed cleanup does not hide why the split failed.
            await Promise.all(ids.map(id => workItemRepository.softDeleteForUser(id, userId))).catch(() => undefined);
            await agentExecutionRepository
              .releaseLoopTicketCreates(executionId, children.length)
              .catch(() => undefined);
            throw error;
          }
        }),
      toolSchema: {
        name: 'loop_ticket_split',
        description:
          'Split a ticket too big for one pass through the loop\'s stages into 2-20 child tickets in the same loop. The ticket becomes an epic: it waits on its children and closes on its own once they all close. Give every child a priority. A child may depend on an earlier child by its index ("$0" is the first) or on existing ticket ids.',
        parameters: {
          type: 'object',
          properties: {
            id: { type: 'string', description: 'Id of an open ticket to split.' },
            children: {
              type: 'array',
              description: `${SPLIT_MIN} to ${SPLIT_MAX} child tickets.`,
              items: {
                type: 'object',
                properties: {
                  title: { type: 'string', description: 'Short title (300 characters max).' },
                  description: { type: 'string', description: 'What needs doing (10,000 characters max).' },
                  stage: { type: 'string', description: "One of the loop's stages. Defaults to its first stage." },
                  priority: PRIORITY_PARAM,
                  dependencies: {
                    type: 'array',
                    items: { type: 'string' },
                    description: 'Earlier children as "$<index>", or existing ticket ids.',
                  },
                },
                required: ['title', 'priority'],
              },
            },
          },
          required: ['id', 'children'],
        },
      },
    }),
  };

  return {
    loop_ticket_handoff: handoff,
    loop_ticket_split: split,
    loop_ticket_list: list,
    loop_ticket_create: create,
    loop_ticket_update: update,
    loop_ticket_unsure: unsure,
  };
}
