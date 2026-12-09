import { Request } from 'express';
import { baseApi } from '@server/middlewares/baseApi';
import { rateLimit } from '@bike4mind/server-utils/middlewares/rateLimit';
import { workItemRepository } from '@bike4mind/database';
import { IWorkItem } from '@bike4mind/common';
import { BadRequestError } from '@bike4mind/utils';
import { verifyOrgPermission } from '@bike4mind/server-utils/utils/orgAccess';
import { assertDependenciesUsable } from '@bike4mind/server-utils/utils/workItemDependencies';
import {
  assertBlockedOnSatisfiable,
  assertLoopTicketAccess,
  makeDueIfReady,
  priorityPatch,
  ticketMovePatch,
  initialStageHistory,
} from '@bike4mind/server-utils/utils/loopTickets';
import { pushLoopChanged, requestLoopDispatch } from '@bike4mind/server-utils/utils/loopDispatch';
import { fireStageTriggers } from '@bike4mind/server-utils/utils/loopHandoff';
import {
  parseStatusFilter,
  validateWorkItemDependencies,
  validateWorkItemDescription,
  validateWorkItemPriority,
  validateWorkItemStatus,
  validateWorkItemTitle,
  WORK_ITEM_RATE_LIMIT,
  WORK_ITEM_RATE_WINDOW_MS,
} from '@bike4mind/server-utils/utils/workItemValidation';

const ALLOWED_ORDER_BY = new Set(['createdAt', 'updatedAt', 'title']);
const ALLOWED_ORDER_DIRECTION = new Set(['asc', 'desc']);
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;

const handler = baseApi()
  .use(rateLimit({ limit: WORK_ITEM_RATE_LIMIT, windowMs: WORK_ITEM_RATE_WINDOW_MS, bucket: 'work-items-collection' }))
  .get<Request<{}, {}, {}, Record<string, string>>>(async (req, res) => {
    const {
      status,
      organizationId,
      loopId,
      query = '',
      page = '1',
      limit = String(DEFAULT_LIMIT),
      orderBy = 'updatedAt',
      orderDirection = 'desc',
    } = req.query;

    const pageNum = parseInt(page, 10);
    const limitNum = parseInt(limit, 10);
    // Cap the page size so a client can't ask for the whole backlog at once.
    const safeLimit = Math.min(Math.max(Number.isFinite(limitNum) ? limitNum : DEFAULT_LIMIT, 1), MAX_LIMIT);
    const safePage = Math.max(Number.isFinite(pageNum) ? pageNum : 1, 1);
    const safeOrderBy = (ALLOWED_ORDER_BY.has(orderBy) ? orderBy : 'updatedAt') as 'createdAt' | 'updatedAt' | 'title';
    const safeOrderDirection = (ALLOWED_ORDER_DIRECTION.has(orderDirection) ? orderDirection : 'desc') as
      'asc' | 'desc';

    // No org-access check on the read path: the filter can only narrow a result
    // set that is already hard-scoped to the caller's own userId, so gating it
    // would 404 a plain org member without protecting anything.
    const statusFilter = parseStatusFilter(status);
    if (loopId !== undefined) await assertLoopTicketAccess(req, loopId);

    const result = await workItemRepository.listForUser(
      req.user!.id,
      {
        ...(statusFilter && { status: statusFilter }),
        ...(organizationId && { organizationId }),
        ...(loopId && { loopId }),
        ...(query && { search: query }),
      },
      { page: safePage, limit: safeLimit },
      { by: safeOrderBy, direction: safeOrderDirection }
    );

    res.json(result);
  })
  .post(async (req, res) => {
    const body = req.body as Partial<Omit<IWorkItem, 'priority' | 'blockedOn'>> & {
      reason?: unknown;
      priority?: unknown;
      blockedOn?: unknown;
    };

    const title = validateWorkItemTitle(body.title);
    const description = validateWorkItemDescription(body.description);
    const requestedStatus = validateWorkItemStatus(body.status);
    const dependencies = validateWorkItemDependencies(body.dependencies) ?? [];
    // Same rule as PATCH: `loopId: null` means not linked, and a stage needs a loop.
    const loop = body.loopId != null ? await assertLoopTicketAccess(req, body.loopId) : undefined;
    for (const field of ['stage', 'priority', 'blockedOn'] as const) {
      if (!loop && body[field] != null) throw new BadRequestError(`${field} is only valid on a loop ticket`);
    }
    // No priority leaves the ticket untriaged: the loop's next triage run sets one.
    const priority = validateWorkItemPriority(body.priority);
    const ticket =
      loop &&
      ticketMovePatch(
        loop,
        undefined,
        { stage: body.stage, status: requestedStatus, reason: body.reason, blockedOn: body.blockedOn },
        'owner'
      );
    const status = ticket?.status ?? requestedStatus ?? 'open';

    if (body.organizationId) {
      await verifyOrgPermission(
        { id: req.user!.id, isAdmin: Boolean(req.user!.isAdmin) },
        body.organizationId,
        'manageContent'
      );
    }

    await assertDependenciesUsable(req.user!.id, dependencies);
    await assertBlockedOnSatisfiable(req.user!.id, dependencies, ticket?.blockedOn);

    const created = await workItemRepository.create({
      userId: req.user!.id,
      ...(body.organizationId && { organizationId: body.organizationId }),
      title,
      // On create there is nothing to clear, so the clearing value is just an omission.
      ...(description ? { description } : {}),
      status,
      dependencies,
      ...(status === 'closed' && { closedAt: new Date() }),
      ...(loop && { loopId: loop.id, stage: ticket!.stage, ...(priority && priorityPatch(priority, 'owner')) }),
      ...(ticket?.statusReason && { statusReason: ticket.statusReason }),
      ...(ticket?.blockedOn && { blockedOn: ticket.blockedOn }),
      ...(ticket && initialStageHistory(ticket)),
    } as Omit<IWorkItem, 'id' | 'createdAt' | 'updatedAt'>);

    if (loop) {
      if (await makeDueIfReady(loop)) await requestLoopDispatch(loop.id, req.logger);
      // The owner's other tabs and browsers; the tab that made the write already updated its own cache.
      await pushLoopChanged(req.user!.id, loop.id, req.logger);
      await fireStageTriggers({ userId: req.user!.id, ticket: created, loop, logger: req.logger });
    }
    res.status(201).json(created);
  });

export default handler;
