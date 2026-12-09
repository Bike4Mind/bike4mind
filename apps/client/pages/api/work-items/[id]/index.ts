import { baseApi } from '@server/middlewares/baseApi';
import { rateLimit } from '@bike4mind/server-utils/middlewares/rateLimit';
import { workItemRepository } from '@bike4mind/database';
import { ILoop, IWorkItem, WorkItemPatch } from '@bike4mind/common';
import { BadRequestError, NotFoundError } from '@bike4mind/utils';
import { ConflictError } from '@bike4mind/server-utils/utils/errors';
import { verifyOrgPermission } from '@bike4mind/server-utils/utils/orgAccess';
import { assertDependenciesUsable } from '@bike4mind/server-utils/utils/workItemDependencies';
import { assertLoopsEnabled } from '@bike4mind/server-utils/utils/loopValidation';
import {
  assertBlockedOnSatisfiable,
  assertLoopTicketAccess,
  makeDueIfReady,
  priorityPatch,
  ticketMovePatch,
} from '@bike4mind/server-utils/utils/loopTickets';
import { pushLoopChanged, requestLoopDispatch } from '@bike4mind/server-utils/utils/loopDispatch';
import { fireStageTriggers, handoffTicket } from '@bike4mind/server-utils/utils/loopHandoff';
import {
  validateWorkItemDependencies,
  validateWorkItemDescription,
  validateWorkItemPriority,
  validateWorkItemStatus,
  validateWorkItemTitle,
  WORK_ITEM_RATE_LIMIT,
  WORK_ITEM_RATE_WINDOW_MS,
} from '@bike4mind/server-utils/utils/workItemValidation';

/** Loop tickets are session-only: an API key (the CLI) cannot read or write one (it still sees them in /graph). */
async function findVisible(req: { user?: { id: string }; apiKeyInfo?: unknown }, id: string) {
  const item = await workItemRepository.findByIdForUser(id, req.user!.id);
  return item && !(item.loopId && req.apiKeyInfo) ? item : null;
}

const handler = baseApi()
  // Explicit bucket: the raw pathname embeds the item id, which would give each
  // id its own counter and make the limit per-item rather than per-route.
  .use(rateLimit({ limit: WORK_ITEM_RATE_LIMIT, windowMs: WORK_ITEM_RATE_WINDOW_MS, bucket: 'work-items-item' }))
  .get(async (req, res) => {
    const id = String(req.query.id);
    const item = await findVisible(req, id);
    if (!item) {
      throw new NotFoundError('Work item not found for id: ' + id);
    }
    if (item.loopId) await assertLoopsEnabled();
    res.json(item);
  })
  .patch(async (req, res) => {
    const id = String(req.query.id);
    // description is widened to allow the explicit null/'' that clears it.
    const body = req.body as Partial<Omit<IWorkItem, 'description' | 'loopId' | 'priority' | 'blockedOn'>> & {
      description?: string | null;
      loopId?: string | null;
      reason?: unknown;
      priority?: unknown;
      blockedOn?: unknown;
      handoffNote?: unknown;
    };

    const existing = await findVisible(req, id);
    if (!existing) {
      throw new NotFoundError('Work item not found for id: ' + id);
    }

    // A loop ticket moving to another loop is a hand-off: one write with its history and both loops' Log rows.
    if (existing.loopId && typeof body.loopId === 'string' && body.loopId !== existing.loopId) {
      await assertLoopTicketAccess(req, existing.loopId);
      const target = await assertLoopTicketAccess(req, body.loopId);
      const extra = Object.entries(body).find(
        ([key, value]) => value !== undefined && !['loopId', 'stage', 'handoffNote'].includes(key)
      );
      if (extra) {
        throw new BadRequestError(
          `${extra[0]} cannot change in the same request as a hand-off to another loop; hand off first, then edit it`
        );
      }
      const { ticket } = await handoffTicket({
        userId: req.user!.id,
        ticketId: existing.id,
        fromLoopId: existing.loopId,
        toLoopId: target.id,
        stage: body.stage ?? undefined,
        by: 'owner',
        note: body.handoffNote,
        logger: req.logger,
      });
      return res.json(ticket);
    }

    const patch: WorkItemPatch = {};

    if (body.title !== undefined) patch.title = validateWorkItemTitle(body.title);
    if (body.description !== undefined) patch.description = validateWorkItemDescription(body.description);

    if (body.organizationId !== undefined) {
      await verifyOrgPermission(
        { id: req.user!.id, isAdmin: Boolean(req.user!.isAdmin) },
        body.organizationId,
        'manageContent'
      );
      patch.organizationId = body.organizationId;
    }

    if (body.dependencies !== undefined) {
      const dependencies = validateWorkItemDependencies(body.dependencies) ?? [];
      await assertDependenciesUsable(req.user!.id, dependencies, id);
      patch.dependencies = dependencies;
    }

    const status = validateWorkItemStatus(body.status);
    const movesLoop = body.loopId !== undefined && body.loopId !== existing.loopId;
    let loop: ILoop | undefined;
    const loopOnly = (['stage', 'priority', 'blockedOn'] as const).find(field => body[field] != null);
    if (body.loopId === null) {
      if (existing.loopId) {
        await assertLoopTicketAccess(req, existing.loopId);
        // A detached ticket leaves its loop's run behind, so it can't stay in_progress under it.
        Object.assign(patch, {
          loopId: null,
          stage: null,
          statusReason: null,
          executionId: null,
          ...priorityPatch(null, 'owner'),
          epic: null,
          blockedOn: null,
          ...(existing.status === 'in_progress' && status === undefined && { status: 'open' }),
        });
      }
    } else if (body.loopId !== undefined || existing.loopId) {
      loop = await assertLoopTicketAccess(req, body.loopId ?? existing.loopId);
    }

    if (loop) {
      // Not a move: a priority change keeps the ticket's run allowance.
      const priority = validateWorkItemPriority(body.priority);
      if (priority) Object.assign(patch, priorityPatch(priority, 'owner'));
      // A ticket moved into another loop starts over in that loop.
      if (movesLoop || body.stage !== undefined || status !== undefined || body.blockedOn != null) {
        // An owner move gives the ticket a fresh run allowance (the scheduler blocks it at ticketRunLimit).
        Object.assign(
          patch,
          { loopId: loop.id, runCount: 0 },
          // A move into another loop starts its history there, as a hand-off does (loopStats reads from it).
          ticketMovePatch(
            loop,
            movesLoop ? undefined : existing,
            { stage: body.stage, status, reason: body.reason, blockedOn: body.blockedOn },
            movesLoop ? 'handoff' : 'owner'
          )
        );
        await assertBlockedOnSatisfiable(req.user!.id, patch.dependencies ?? existing.dependencies, patch.blockedOn);
      }
    } else if (loopOnly) {
      throw new BadRequestError(`${loopOnly} is only valid on a loop ticket`);
    } else if (status !== undefined && status !== existing.status) {
      patch.status = status;
      // closedAt tracks the latest close, and is cleared when the item reopens.
      patch.closedAt = status === 'closed' ? new Date() : null;
    }

    // A loop ticket can be folded by its loop between the read above and this write; the patch was
    // computed from the old status, so it only lands if that status still holds.
    const expectedStatus = existing.loopId ? existing.status : undefined;
    const updated = await workItemRepository.updateForUser(id, req.user!.id, patch, expectedStatus);
    if (!updated) {
      if (expectedStatus) throw new ConflictError('Ticket changed while saving; reload and try again');
      throw new NotFoundError('Work item not found for id: ' + id);
    }

    if (loop) {
      if (await makeDueIfReady(loop)) await requestLoopDispatch(loop.id, req.logger);
      // The owner's other tabs and browsers; the tab that made the write already updated its own cache.
      await pushLoopChanged(req.user!.id, loop.id, req.logger);
      if (updated.stage !== existing.stage || existing.loopId !== loop.id) {
        await fireStageTriggers({ userId: req.user!.id, ticket: updated, loop, logger: req.logger });
      }
    }
    res.json(updated);
  })
  // Not gated on EnableLoops: as with deleting a loop, owners can always clean up its tickets.
  .delete(async (req, res) => {
    const id = String(req.query.id);
    if (req.apiKeyInfo && !(await findVisible(req, id))) {
      throw new NotFoundError('Work item not found for id: ' + id);
    }
    const deleted = await workItemRepository.softDeleteForUser(id, req.user!.id);
    if (!deleted) {
      throw new NotFoundError('Work item not found for id: ' + id);
    }
    res.status(204).end();
  });

export default handler;
