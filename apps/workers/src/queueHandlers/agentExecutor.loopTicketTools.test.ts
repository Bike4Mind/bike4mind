import { beforeEach, describe, expect, it, vi } from 'vitest';
import { classifyToolPermission, LOOP_TICKET_TOOL_NAMES } from '@bike4mind/common';

const loops = vi.hoisted(() => ({
  findByIdAndUserId: vi.fn(),
  makeDueNow: vi.fn(),
  listTriggeredBy: vi.fn(),
}));
const items = vi.hoisted(() => ({
  findByIdForUser: vi.fn(),
  findManyByIdsForUser: vi.fn(),
  detectDependencyCycle: vi.fn(),
  listForUser: vi.fn(),
  create: vi.fn(),
  updateForUser: vi.fn(),
  findNextReadyForLoop: vi.fn(),
  listUntriagedForLoop: vi.fn(),
  softDeleteForUser: vi.fn(),
}));
const executions = vi.hoisted(() => {
  const counts = new Map<string, number>();
  return {
    counts,
    reserveLoopTicketCreates: vi.fn(async (id: string, count: number, max: number) => {
      const used = counts.get(id) ?? 0;
      if (used + count > max) return false;
      counts.set(id, used + count);
      return true;
    }),
    releaseLoopTicketCreates: vi.fn(async (id: string, count: number) => {
      counts.set(id, (counts.get(id) ?? 0) - count);
    }),
  };
});
const events = vi.hoisted(() => ({ recordUnsure: vi.fn(), recordHandoff: vi.fn(), closeAskedForHandoff: vi.fn() }));
vi.mock('@bike4mind/database', () => ({
  agentExecutionRepository: executions,
  loopEventRepository: events,
  loopRepository: loops,
  workItemRepository: items,
  adminSettingsRepository: { getSettingsValue: async () => true },
}));
const dispatch = vi.hoisted(() => ({ requestLoopDispatch: vi.fn(), pushLoopChanged: vi.fn() }));
vi.mock('@bike4mind/server-utils/utils/loopDispatch', () => dispatch);

import {
  buildLoopTicketTools,
  MAX_TICKET_CREATES_PER_RUN,
  resolveLoopTicketTools,
} from './agentExecutor.loopTicketTools';

const OWN = '507f1f77bcf86cd799439011';
const SIBLING = '507f1f77bcf86cd799439012';
const FOREIGN = '507f1f77bcf86cd799439013';
// The run's loop may hand tickets to SIBLING.
const loop = (id: string, overrides: Record<string, unknown> = {}) => ({
  id,
  userId: 'u1',
  name: id === OWN ? 'Own' : 'Sibling',
  status: 'live',
  stages: ['todo', 'doing', 'done'],
  ...(id === OWN && { handoffTargets: [SIBLING] }),
  ...overrides,
});

const run = (tools: ReturnType<typeof buildLoopTicketTools>, name: string, params: unknown) =>
  tools[name].implementation({ userId: 'u1' } as never).toolFn(params) as Promise<string>;

beforeEach(() => {
  vi.clearAllMocks();
  executions.counts.clear();
  // Ownership is the repository's userId scope: another user's loop simply is not found.
  loops.findByIdAndUserId.mockImplementation(async (id: string, userId: string) =>
    userId === 'u1' && (id === OWN || id === SIBLING) ? loop(id) : null
  );
  items.create.mockImplementation(async (doc: Record<string, unknown>) => ({ id: 't-new', ...doc }));
  items.updateForUser.mockImplementation(async (id: string, _u: string, patch: Record<string, unknown>) => ({
    id,
    dependencies: [],
    ...patch,
  }));
  items.findNextReadyForLoop.mockResolvedValue(null);
  items.listUntriagedForLoop.mockResolvedValue([]);
  loops.listTriggeredBy.mockResolvedValue([]);
  events.recordHandoff.mockResolvedValue(undefined);
});

describe('resolveLoopTicketTools', () => {
  it('offers the tools only on a loop run with EnableLoops on, and loop_ticket_handoff only with hand-off targets', async () => {
    const on = await resolveLoopTicketTools({ loopId: OWN, loopsEnabled: true, userId: 'u1', executionId: 'exec-1' });
    expect(on.loopTicketEnabledTools).toEqual(LOOP_TICKET_TOOL_NAMES);
    expect(Object.keys(on.loopTicketExternalTools).sort()).toEqual([...LOOP_TICKET_TOOL_NAMES].sort());
    const none = await resolveLoopTicketTools({
      loopId: SIBLING,
      loopsEnabled: true,
      userId: 'u1',
      executionId: 'exec-1',
    });
    expect(none.loopTicketEnabledTools).not.toContain('loop_ticket_handoff');
    expect(none.loopTicketExternalTools).not.toHaveProperty('loop_ticket_handoff');
    for (const off of [
      { loopId: OWN, loopsEnabled: false, userId: 'u1', executionId: 'exec-1' },
      { loopId: undefined, loopsEnabled: true, userId: 'u1', executionId: 'exec-1' },
    ]) {
      const { loopTicketEnabledTools, loopTicketExternalTools } = await resolveLoopTicketTools(off);
      expect(loopTicketEnabledTools).toEqual([]);
      expect(loopTicketExternalTools).toEqual({});
    }
  });

  it('every tool is allowed on a headless loop run, whose approvedTools carry the names', () => {
    const approved = ['web_search', ...LOOP_TICKET_TOOL_NAMES];
    for (const name of LOOP_TICKET_TOOL_NAMES) expect(classifyToolPermission(name, approved, [])).toBe('allowed');
    // Without the pre-approval the write tools would be refused on a run with nobody to ask.
    expect(classifyToolPermission('loop_ticket_create', [], [])).toBe('needs_approval');
  });
});

describe('after a ticket write', () => {
  it('asks for a dispatch of the loop it made due, and refreshes that loop page', async () => {
    items.findNextReadyForLoop.mockResolvedValue({ id: 't-new' });
    loops.makeDueNow.mockResolvedValue(true);
    const tools = buildLoopTicketTools({ userId: 'u1', loopId: OWN, executionId: 'exec-1' });
    await run(tools, 'loop_ticket_create', { title: 'B', loopId: SIBLING });

    expect(dispatch.requestLoopDispatch).toHaveBeenCalledWith(SIBLING, expect.anything());
    expect(dispatch.pushLoopChanged).toHaveBeenCalledWith('u1', SIBLING, expect.anything());
  });

  it('only refreshes the page when nothing is ready to run', async () => {
    const tools = buildLoopTicketTools({ userId: 'u1', loopId: OWN, executionId: 'exec-1' });
    await run(tools, 'loop_ticket_create', { title: 'A' });

    expect(loops.makeDueNow).not.toHaveBeenCalled();
    expect(dispatch.requestLoopDispatch).not.toHaveBeenCalled();
    expect(dispatch.pushLoopChanged).toHaveBeenCalledWith('u1', OWN, expect.anything());
  });
});

describe('loop_ticket_create', () => {
  it('files into its own loop by default and into another loop of the same user', async () => {
    const tools = buildLoopTicketTools({ userId: 'u1', loopId: OWN, executionId: 'exec-1' });
    await run(tools, 'loop_ticket_create', { title: 'A' });
    await run(tools, 'loop_ticket_create', { title: 'B', loopId: SIBLING, stage: 'doing' });

    expect(items.create).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        loopId: OWN,
        stage: 'todo',
        status: 'open',
        stageHistory: [{ stage: 'todo', at: expect.any(Date), by: 'run' }],
      })
    );
    expect(items.create).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        loopId: SIBLING,
        stage: 'doing',
        userId: 'u1',
        stageHistory: [{ stage: 'doing', at: expect.any(Date), by: 'handoff' }],
      })
    );
  });

  it('records a create into another loop as a run hand-off, logged on both loops', async () => {
    const tools = buildLoopTicketTools({ userId: 'u1', loopId: OWN, executionId: 'exec-1' });
    await run(tools, 'loop_ticket_create', { title: 'B', loopId: SIBLING });
    expect(items.create).toHaveBeenCalledWith(
      expect.objectContaining({
        loopId: SIBLING,
        handoffCount: 1,
        handoffs: [expect.objectContaining({ fromLoopId: OWN, toLoopId: SIBLING, by: 'run', executionId: 'exec-1' })],
      })
    );
    expect(events.recordHandoff).toHaveBeenCalledWith(
      expect.objectContaining({
        fromLoop: expect.objectContaining({ id: OWN }),
        toLoop: expect.objectContaining({ id: SIBLING }),
      })
    );
    await run(tools, 'loop_ticket_create', { title: 'A' });
    expect(items.create.mock.lastCall![0]).not.toHaveProperty('handoffs');
  });

  it("refuses a loop outside the run loop's hand-off list, naming the list", async () => {
    loops.findByIdAndUserId.mockImplementation(async (id: string) =>
      id === OWN || id === SIBLING ? loop(id, { handoffTargets: undefined }) : null
    );
    const tools = buildLoopTicketTools({ userId: 'u1', loopId: OWN, executionId: 'exec-1' });
    expect(await run(tools, 'loop_ticket_create', { title: 'B', loopId: SIBLING })).toMatch(
      /^Error: .*hand-off list \(handoffTargets: none\)/
    );
    expect(items.create).not.toHaveBeenCalled();
  });

  it("refuses another user's loop with the same text as a missing one", async () => {
    const tools = buildLoopTicketTools({ userId: 'u1', loopId: OWN, executionId: 'exec-1' });
    expect(await run(tools, 'loop_ticket_create', { title: 'A', loopId: FOREIGN })).toBe('Error: loop not found');
    expect(await run(tools, 'loop_ticket_create', { title: 'A', loopId: 'nope' })).toBe('Error: loop not found');
    expect(items.create).not.toHaveBeenCalled();
  });

  it('returns validation errors to the model', async () => {
    const tools = buildLoopTicketTools({ userId: 'u1', loopId: OWN, executionId: 'exec-1' });
    expect(await run(tools, 'loop_ticket_create', { title: '' })).toMatch(/^Error: .*title/);
    expect(await run(tools, 'loop_ticket_create', { title: 'A', stage: 'nope' })).toMatch(/^Error: stage must be/);
  });

  it(`stops after ${MAX_TICKET_CREATES_PER_RUN} creates in one run, across executor continuations`, async () => {
    const half = MAX_TICKET_CREATES_PER_RUN / 2;
    const first = buildLoopTicketTools({ userId: 'u1', loopId: OWN, executionId: 'exec-1' });
    for (let i = 0; i < half; i++) await run(first, 'loop_ticket_create', { title: `T${i}` });
    // A continuation rebuilds the tools; the count lives on the run.
    const next = buildLoopTicketTools({ userId: 'u1', loopId: OWN, executionId: 'exec-1' });
    for (let i = half; i < MAX_TICKET_CREATES_PER_RUN; i++) await run(next, 'loop_ticket_create', { title: `T${i}` });
    expect(await run(next, 'loop_ticket_create', { title: 'one too many' })).toMatch(/^Error: at most/);
    expect(items.create).toHaveBeenCalledTimes(MAX_TICKET_CREATES_PER_RUN);
    const other = buildLoopTicketTools({ userId: 'u1', loopId: OWN, executionId: 'exec-2' });
    expect(await run(other, 'loop_ticket_create', { title: 'another run' })).not.toMatch(/^Error/);
  });
  it('gives a failed create its slot back', async () => {
    const tools = buildLoopTicketTools({ userId: 'u1', loopId: OWN, executionId: 'exec-1' });
    items.create.mockRejectedValueOnce(new Error('write failed'));
    await expect(run(tools, 'loop_ticket_create', { title: 'lost' })).rejects.toThrow('write failed');
    for (let i = 0; i < MAX_TICKET_CREATES_PER_RUN; i++) await run(tools, 'loop_ticket_create', { title: `T${i}` });
    expect(await run(tools, 'loop_ticket_create', { title: 'one too many' })).toMatch(/^Error: at most/);
    expect(items.create).toHaveBeenCalledTimes(MAX_TICKET_CREATES_PER_RUN + 1);
  });
  it('files a blocked owner step with its reason, and requires the reason', async () => {
    const tools = buildLoopTicketTools({ userId: 'u1', loopId: OWN, executionId: 'exec-1' });
    expect(await run(tools, 'loop_ticket_create', { title: 'A', status: 'blocked' })).toMatch(/reason is required/);
    expect(await run(tools, 'loop_ticket_create', { title: 'A', status: 'closed' })).toMatch(/^Error: status must be/);
    expect(items.create).not.toHaveBeenCalled();

    await run(tools, 'loop_ticket_create', { title: 'Approve spend', status: 'blocked', reason: ' needs a yes ' });
    expect(items.create).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'blocked', statusReason: 'needs a yes', stage: 'todo' })
    );
  });
});

describe('priority and blockedOn', () => {
  const DEP = '507f1f77bcf86cd799439021';
  const tools = () => buildLoopTicketTools({ userId: 'u1', loopId: OWN, executionId: 'exec-1' });

  it('loop_ticket_create stores a priority as agent-set (none: untriaged) and parks on an open dependency', async () => {
    items.findManyByIdsForUser.mockResolvedValue([{ id: DEP, status: 'open', dependencies: [] }]);
    expect(JSON.parse(await run(tools(), 'loop_ticket_create', { title: 'A' }))).not.toHaveProperty('priority');
    expect(items.create.mock.lastCall![0]).not.toHaveProperty('priority');
    await run(tools(), 'loop_ticket_create', { title: 'B', priority: 'p0' });
    expect(items.create).toHaveBeenLastCalledWith(
      expect.objectContaining({ priority: 'p0', prioritySetBy: 'agent', prioritySetAt: expect.any(Date) })
    );

    const parked = JSON.parse(
      await run(tools(), 'loop_ticket_create', {
        title: 'C',
        dependencies: [DEP],
        status: 'blocked',
        blockedOn: 'dependencies',
      })
    );
    expect(parked).toMatchObject({
      status: 'blocked',
      statusReason: 'Waiting on dependencies',
      blockedOn: 'dependencies',
    });
  });

  it('loop_ticket_create rejects an unknown priority or blockedOn, and blockedOn without an open dependency', async () => {
    expect(await run(tools(), 'loop_ticket_create', { title: 'A', priority: 'urgent' })).toMatch(/priority must be/);
    expect(await run(tools(), 'loop_ticket_create', { title: 'A', status: 'blocked', blockedOn: 'ci' })).toMatch(
      /blockedOn must be/
    );
    expect(await run(tools(), 'loop_ticket_create', { title: 'A', blockedOn: 'dependencies' })).toMatch(
      /only valid with status blocked/
    );
    items.findManyByIdsForUser.mockResolvedValue([]);
    expect(
      await run(tools(), 'loop_ticket_create', { title: 'A', status: 'blocked', blockedOn: 'dependencies' })
    ).toMatch(/needs an open dependency/);
    expect(items.create).not.toHaveBeenCalled();
  });

  it('loop_ticket_update sets priority, replaces dependencies (rejecting a cycle) and parks on them', async () => {
    items.findByIdForUser.mockResolvedValue({ id: 't1', loopId: OWN, stage: 'todo', status: 'open', dependencies: [] });
    items.findManyByIdsForUser.mockResolvedValue([{ id: DEP, status: 'open', dependencies: [] }]);

    await run(tools(), 'loop_ticket_update', { id: 't1', priority: 'p1' });
    expect(items.updateForUser).toHaveBeenLastCalledWith(
      't1',
      'u1',
      { priority: 'p1', prioritySetBy: 'agent', prioritySetAt: expect.any(Date) },
      'open'
    );

    items.detectDependencyCycle.mockResolvedValueOnce(true);
    expect(await run(tools(), 'loop_ticket_update', { id: 't1', dependencies: [DEP] })).toMatch(/cycle/);

    await run(tools(), 'loop_ticket_update', {
      id: 't1',
      dependencies: [DEP],
      status: 'blocked',
      blockedOn: 'dependencies',
    });
    expect(items.detectDependencyCycle).toHaveBeenLastCalledWith('u1', [DEP], 't1');
    expect(items.updateForUser).toHaveBeenLastCalledWith(
      't1',
      'u1',
      expect.objectContaining({ dependencies: [DEP], status: 'blocked', blockedOn: 'dependencies' }),
      'open'
    );
  });

  it('loop_ticket_update clears blockedOn on a later status or reason change', async () => {
    items.findByIdForUser.mockResolvedValue({
      id: 't1',
      loopId: OWN,
      stage: 'todo',
      status: 'blocked',
      blockedOn: 'dependencies',
      dependencies: [DEP],
    });
    await run(tools(), 'loop_ticket_update', { id: 't1', status: 'open' });
    expect(items.updateForUser.mock.lastCall![2]).toMatchObject({ blockedOn: null });
    await run(tools(), 'loop_ticket_update', { id: 't1', status: 'blocked', reason: 'Needs a login' });
    expect(items.updateForUser.mock.lastCall![2]).toMatchObject({ blockedOn: null, statusReason: 'Needs a login' });
  });
});

describe('loop_ticket_update', () => {
  it('refuses a plain work item as not found', async () => {
    items.findByIdForUser.mockResolvedValue({ id: 'w1', title: 'Plain', status: 'open', dependencies: [] });
    const tools = buildLoopTicketTools({ userId: 'u1', loopId: OWN, executionId: 'exec-1' });
    expect(await run(tools, 'loop_ticket_update', { id: 'w1', status: 'closed' })).toBe('Error: ticket not found');
    expect(items.updateForUser).not.toHaveBeenCalled();
  });

  it("changes a ticket of a hand-off target, but not of a loop outside the run loop's hand-off list", async () => {
    const OTHER = '507f1f77bcf86cd799439014';
    loops.findByIdAndUserId.mockImplementation(async (id: string) =>
      [OWN, SIBLING, OTHER].includes(id) ? loop(id) : null
    );
    const ticket = (loopId: string) => ({ id: 't1', loopId, stage: 'todo', status: 'open', dependencies: [] });
    const tools = buildLoopTicketTools({ userId: 'u1', loopId: OWN, executionId: 'exec-1' });

    items.findByIdForUser.mockResolvedValue(ticket(OTHER));
    expect(await run(tools, 'loop_ticket_update', { id: 't1', title: 'New' })).toMatch(/^Error: .*hand-off list/);
    expect(
      await run(tools, 'loop_ticket_split', {
        id: 't1',
        children: [
          { title: 'A', priority: 'p1' },
          { title: 'B', priority: 'p1' },
        ],
      })
    ).toMatch(/^Error: .*hand-off list/);
    expect(items.updateForUser).not.toHaveBeenCalled();
    expect(items.create).not.toHaveBeenCalled();

    items.findByIdForUser.mockResolvedValue(ticket(SIBLING));
    await run(tools, 'loop_ticket_update', { id: 't1', title: 'New' });
    expect(items.updateForUser).toHaveBeenCalledWith('t1', 'u1', expect.objectContaining({ title: 'New' }), 'open');
  });

  it('refuses to change a ticket another run is working, but its own run may', async () => {
    loops.findByIdAndUserId.mockImplementation(async (id: string) => (id === OWN ? loop(id) : null));
    const ticket = (executionId: string) => ({
      id: 't1',
      loopId: OWN,
      stage: 'todo',
      status: 'in_progress',
      executionId,
      dependencies: [],
    });
    const tools = buildLoopTicketTools({ userId: 'u1', loopId: OWN, executionId: 'exec-1' });

    items.findByIdForUser.mockResolvedValue(ticket('exec-2'));
    expect(await run(tools, 'loop_ticket_update', { id: 't1', title: 'New' })).toMatch(/^Error: .*another run/);
    expect(items.updateForUser).not.toHaveBeenCalled();

    items.findByIdForUser.mockResolvedValue(ticket('exec-1'));
    await run(tools, 'loop_ticket_update', { id: 't1', title: 'New' });
    expect(items.updateForUser).toHaveBeenCalledWith(
      't1',
      'u1',
      expect.objectContaining({ title: 'New' }),
      'in_progress'
    );
  });

  it('blocks its own ticket with a reason, and requires the reason', async () => {
    items.findByIdForUser.mockResolvedValue({
      id: 't1',
      loopId: OWN,
      stage: 'todo',
      status: 'in_progress',
      executionId: 'exec-1',
      dependencies: [],
    });
    const tools = buildLoopTicketTools({ userId: 'u1', loopId: OWN, executionId: 'exec-1' });
    expect(await run(tools, 'loop_ticket_update', { id: 't1', status: 'blocked' })).toMatch(/reason is required/);

    await run(tools, 'loop_ticket_update', { id: 't1', status: 'blocked', reason: 'needs a login' });
    expect(items.updateForUser).toHaveBeenCalledWith(
      't1',
      'u1',
      expect.objectContaining({ status: 'blocked', statusReason: 'needs a login', stage: 'todo' }),
      'in_progress'
    );
  });

  it('records a stage move as made by the run, and a same-stage write as no move', async () => {
    items.findByIdForUser.mockResolvedValue({ id: 't1', loopId: OWN, stage: 'todo', status: 'open', dependencies: [] });
    const tools = buildLoopTicketTools({ userId: 'u1', loopId: OWN, executionId: 'exec-1' });
    await run(tools, 'loop_ticket_update', { id: 't1', stage: 'doing' });
    expect(items.updateForUser.mock.lastCall![2]).toMatchObject({ stageHistoryEntry: { stage: 'doing', by: 'run' } });
    await run(tools, 'loop_ticket_update', { id: 't1', stage: 'todo', status: 'blocked', reason: 'stuck' });
    expect(items.updateForUser.mock.lastCall![2]).not.toHaveProperty('stageHistoryEntry');
  });

  it('tells the model when its loop folded the ticket mid-update, instead of overwriting the fold', async () => {
    items.findByIdForUser.mockResolvedValue({
      id: 't1',
      loopId: OWN,
      stage: 'doing',
      status: 'in_progress',
      executionId: 'exec-1',
      dependencies: [],
    });
    items.updateForUser.mockResolvedValueOnce(null);
    const tools = buildLoopTicketTools({ userId: 'u1', loopId: OWN, executionId: 'exec-1' });

    expect(await run(tools, 'loop_ticket_update', { id: 't1', status: 'closed' })).toMatch(/^Error: ticket changed/);
    expect(items.updateForUser).toHaveBeenCalledWith('t1', 'u1', expect.anything(), 'in_progress');
  });

  it("hands a ticket to a loop on the hand-off list, never to another user's, and alone", async () => {
    items.findByIdForUser.mockResolvedValue({
      id: 't1',
      loopId: OWN,
      stage: 'doing',
      status: 'open',
      dependencies: [],
    });
    const tools = buildLoopTicketTools({ userId: 'u1', loopId: OWN, executionId: 'exec-1' });

    expect(await run(tools, 'loop_ticket_update', { id: 't1', loopId: FOREIGN })).toBe(
      `Error: Loops can only hand off to your own loops for now: none of your loops has the id "${FOREIGN}" (pass a loop id, not its name)`
    );
    expect(await run(tools, 'loop_ticket_update', { id: 't1', loopId: SIBLING, title: 'x' })).toMatch(
      /^Error: title cannot change in the same call.*loop_ticket_handoff/
    );
    await run(tools, 'loop_ticket_update', { id: 't1', loopId: SIBLING });
    expect(items.updateForUser).toHaveBeenCalledWith(
      't1',
      'u1',
      expect.objectContaining({ loopId: SIBLING, stage: 'todo', status: 'open', runCount: 0, handoffCount: 1 }),
      'open',
      { loopId: OWN, executionId: null }
    );
  });
});

describe('loop_ticket_unsure', () => {
  const ticket = (overrides: Record<string, unknown> = {}) => ({
    id: 't1',
    loopId: OWN,
    title: 'Pick a region',
    stage: 'doing',
    status: 'in_progress',
    dependencies: [],
    ...overrides,
  });

  it('records an asked unsure event for the run, then blocks the ticket as Unsure', async () => {
    items.findByIdForUser.mockResolvedValue(ticket());
    const tools = buildLoopTicketTools({ userId: 'u1', loopId: OWN, executionId: 'exec-1' });

    const result = JSON.parse(await run(tools, 'loop_ticket_unsure', { id: 't1', question: ' EU or US? ' }));

    expect(events.recordUnsure).toHaveBeenCalledTimes(1);
    expect(events.recordUnsure).toHaveBeenCalledWith(
      expect.objectContaining({
        source: 'asked',
        loopId: OWN,
        userId: 'u1',
        executionId: 'exec-1',
        workItemId: 't1',
        ticketTitle: 'Pick a region',
        reason: 'EU or US?',
      })
    );
    expect(items.updateForUser).toHaveBeenCalledWith(
      't1',
      'u1',
      expect.objectContaining({ status: 'blocked', statusReason: 'Unsure: EU or US?' }),
      'in_progress'
    );
    expect(result).toMatchObject({ status: 'blocked', statusReason: 'Unsure: EU or US?' });
  });

  it('records the event before parking the ticket, and does not invite a retry when the park loses a race', async () => {
    items.findByIdForUser.mockResolvedValue(ticket());
    items.updateForUser.mockResolvedValueOnce(null);
    const tools = buildLoopTicketTools({ userId: 'u1', loopId: OWN, executionId: 'exec-1' });

    const result = await run(tools, 'loop_ticket_unsure', { id: 't1', question: 'Q' });

    expect(result).not.toMatch(/^Error/);
    expect(result).toContain('not parked');
    expect(events.recordUnsure.mock.invocationCallOrder[0]).toBeLessThan(
      items.updateForUser.mock.invocationCallOrder[0]
    );
  });

  it('does not ask again while the ticket is already waiting on the owner', async () => {
    items.findByIdForUser.mockResolvedValue(ticket({ status: 'blocked', statusReason: 'Unsure: EU or US?' }));
    const tools = buildLoopTicketTools({ userId: 'u1', loopId: OWN, executionId: 'exec-1' });

    const result = await run(tools, 'loop_ticket_unsure', { id: 't1', question: 'And which city?' });

    expect(result).not.toMatch(/^Error/);
    expect(result).toContain('already waiting on the owner');
    expect(events.recordUnsure).not.toHaveBeenCalled();
    expect(items.updateForUser).not.toHaveBeenCalled();
  });

  it("refuses an empty question, another loop's ticket and a closed ticket, writing nothing", async () => {
    const tools = buildLoopTicketTools({ userId: 'u1', loopId: OWN, executionId: 'exec-1' });
    items.findByIdForUser.mockResolvedValue(ticket());
    expect(await run(tools, 'loop_ticket_unsure', { id: 't1', question: '  ' })).toBe('Error: question is required');
    items.findByIdForUser.mockResolvedValue(ticket({ loopId: SIBLING }));
    expect(await run(tools, 'loop_ticket_unsure', { id: 't1', question: 'Q' })).toBe('Error: ticket not found');
    items.findByIdForUser.mockResolvedValue(ticket({ status: 'closed' }));
    expect(await run(tools, 'loop_ticket_unsure', { id: 't1', question: 'Q' })).toBe('Error: ticket is closed');

    expect(events.recordUnsure).not.toHaveBeenCalled();
    expect(items.updateForUser).not.toHaveBeenCalled();
  });
});

describe('loop_ticket_handoff', () => {
  const ticket = (overrides: Record<string, unknown> = {}) => ({
    id: 't1',
    loopId: OWN,
    title: 'Bug',
    stage: 'doing',
    status: 'in_progress',
    executionId: 'exec-1',
    dependencies: [],
    ...overrides,
  });

  it("hands off the run's own running ticket with a note", async () => {
    items.findByIdForUser.mockResolvedValue(ticket());
    const tools = buildLoopTicketTools({ userId: 'u1', loopId: OWN, executionId: 'exec-1' });
    const result = JSON.parse(
      await run(tools, 'loop_ticket_handoff', { id: 't1', loopId: SIBLING, stage: 'doing', note: 'over to you' })
    );
    expect(result).toMatchObject({ handedOff: true, ticket: { loopId: SIBLING, stage: 'doing' } });
    expect(items.updateForUser).toHaveBeenCalledWith(
      't1',
      'u1',
      expect.objectContaining({
        handoffs: [expect.objectContaining({ note: 'over to you', toLoopName: 'Sibling' })],
      }),
      'in_progress',
      { loopId: OWN, executionId: 'exec-1' }
    );
  });

  it("refuses another run's ticket, another loop's ticket and an epic", async () => {
    const tools = buildLoopTicketTools({ userId: 'u1', loopId: OWN, executionId: 'exec-1' });
    items.findByIdForUser.mockResolvedValue(ticket({ executionId: 'exec-2' }));
    expect(await run(tools, 'loop_ticket_handoff', { id: 't1', loopId: SIBLING })).toMatch(/^Error: .*being worked/);
    items.findByIdForUser.mockResolvedValue(ticket({ loopId: SIBLING }));
    expect(await run(tools, 'loop_ticket_handoff', { id: 't1', loopId: OWN })).toMatch(/only a ticket of this loop/);
    items.findByIdForUser.mockResolvedValue(ticket({ status: 'blocked', epic: true }));
    expect(await run(tools, 'loop_ticket_handoff', { id: 't1', loopId: SIBLING })).toMatch(/epic/);
    expect(items.updateForUser).not.toHaveBeenCalled();
  });

  it('past the cap, blocks the ticket in place and says not to retry', async () => {
    items.findByIdForUser.mockResolvedValue(ticket({ status: 'open', executionId: undefined, handoffCount: 4 }));
    const tools = buildLoopTicketTools({ userId: 'u1', loopId: OWN, executionId: 'exec-1' });
    const result = JSON.parse(await run(tools, 'loop_ticket_handoff', { id: 't1', loopId: SIBLING }));
    expect(result).toMatchObject({ handedOff: false, ticket: { status: 'blocked' } });
    expect(result.note).toMatch(/do not hand it off again/);
    expect(items.updateForUser.mock.lastCall![2]).not.toHaveProperty('loopId');
  });
});

describe('desktop-stage tickets', () => {
  const desktopLoop = { ...loop(OWN), stageConfig: [{ stage: 'doing', runner: 'desktop' }] };
  const ticket = { id: 't1', loopId: OWN, title: 'Ship it', stage: 'doing', status: 'open', dependencies: [] };

  beforeEach(() => {
    loops.findByIdAndUserId.mockImplementation(async (id: string) =>
      id === OWN ? desktopLoop : id === SIBLING ? loop(SIBLING) : null
    );
    items.findByIdForUser.mockResolvedValue(ticket);
  });

  it('refuses to move, edit, block or park a ticket in a desktop stage, writing nothing', async () => {
    const tools = buildLoopTicketTools({ userId: 'u1', loopId: OWN, executionId: 'exec-1' });
    for (const params of [
      { id: 't1', stage: 'todo' },
      { id: 't1', title: 'Renamed' },
      { id: 't1', status: 'closed' },
      { id: 't1', status: 'blocked', reason: 'x' },
      { id: 't1', loopId: SIBLING },
    ]) {
      expect(await run(tools, 'loop_ticket_update', params)).toMatch(/^Error: .*desktop/);
    }
    expect(await run(tools, 'loop_ticket_unsure', { id: 't1', question: 'Which?' })).toMatch(/^Error: .*desktop/);
    expect(items.updateForUser).not.toHaveBeenCalled();
    expect(events.recordUnsure).not.toHaveBeenCalled();
  });

  it('sets only the priority of a desktop-stage ticket, so triage can reach it', async () => {
    items.updateForUser.mockResolvedValue({ ...ticket, priority: 'p1' });
    const tools = buildLoopTicketTools({ userId: 'u1', loopId: OWN, executionId: 'exec-1' });
    expect(await run(tools, 'loop_ticket_update', { id: 't1', priority: 'p1' })).not.toMatch(/^Error/);
    expect(items.updateForUser).toHaveBeenCalledWith(
      't1',
      'u1',
      expect.objectContaining({ priority: 'p1', prioritySetBy: 'agent' }),
      'open'
    );
    expect(await run(tools, 'loop_ticket_update', { id: 't1', priority: 'p1', title: 'x' })).toMatch(
      /^Error: .*desktop/
    );
  });

  it('still moves a cloud-stage ticket into a desktop stage, and marks desktop tickets in the list', async () => {
    items.findByIdForUser.mockResolvedValue({ ...ticket, stage: 'todo' });
    items.listForUser.mockResolvedValue({ data: [ticket, { ...ticket, id: 't2', stage: 'todo' }], hasMore: false });
    const tools = buildLoopTicketTools({ userId: 'u1', loopId: OWN, executionId: 'exec-1' });

    await run(tools, 'loop_ticket_update', { id: 't1', stage: 'doing' });
    expect(items.updateForUser).toHaveBeenCalledWith('t1', 'u1', expect.objectContaining({ stage: 'doing' }), 'open');

    const listed = JSON.parse(await run(tools, 'loop_ticket_list', {}));
    expect(listed.desktopStages).toEqual(['doing']);
    expect(listed.tickets.map((t: { id: string; desktopRunner?: boolean }) => [t.id, t.desktopRunner])).toEqual([
      ['t1', true],
      ['t2', undefined],
    ]);
  });
});

describe('loop_ticket_list', () => {
  const tools = () => buildLoopTicketTools({ userId: 'u1', loopId: OWN, executionId: 'exec-1' });
  const open = { id: 't1', loopId: OWN, stage: 'todo', status: 'open' };
  const closed = { id: 't2', loopId: OWN, stage: 'done', status: 'closed' };

  beforeEach(() => {
    items.listForUser.mockImplementation(async (_userId: string, filters: { status: string[] }) => {
      const data = [open, closed].filter(t => filters.status.includes(t.status));
      return { data, hasMore: false, total: data.length };
    });
  });

  it('leaves closed tickets out unless asked, and counts them', async () => {
    const listed = JSON.parse(await run(tools(), 'loop_ticket_list', {}));
    expect(listed.tickets.map((t: { id: string }) => t.id)).toEqual(['t1']);
    expect(listed.closedOmitted).toBe(1);

    const asked = JSON.parse(await run(tools(), 'loop_ticket_list', { status: 'closed' }));
    expect(asked.tickets.map((t: { id: string }) => t.id)).toEqual(['t2']);
    expect(asked).not.toHaveProperty('closedOmitted');
  });

  it('lists a loop on the hand-off list or one this loop oversees, never another of the owner', async () => {
    const OVERSEEN = '507f1f77bcf86cd799439014';
    const OTHER = '507f1f77bcf86cd799439015';
    loops.findByIdAndUserId.mockImplementation(async (id: string) =>
      id === OWN ? loop(OWN, { oversees: [OVERSEEN] }) : [SIBLING, OVERSEEN, OTHER].includes(id) ? loop(id) : null
    );
    expect(JSON.parse(await run(tools(), 'loop_ticket_list', { loopId: SIBLING })).loopId).toBe(SIBLING);
    expect(JSON.parse(await run(tools(), 'loop_ticket_list', { loopId: OVERSEEN })).loopId).toBe(OVERSEEN);
    expect(await run(tools(), 'loop_ticket_list', { loopId: OTHER })).toMatch(/^Error: only this loop's tickets/);
    expect(items.listForUser).not.toHaveBeenCalledWith(
      'u1',
      expect.objectContaining({ loopId: OTHER }),
      expect.anything(),
      expect.anything()
    );
  });

  it('says in its description that closed tickets are left out', () => {
    const schema = tools().loop_ticket_list.implementation({ userId: 'u1' } as never).toolSchema;
    expect(schema.description).toMatch(/status: 'closed'/);
  });
});

describe('loop_ticket_split', () => {
  const DEP = '507f1f77bcf86cd799439021';
  const tools = () => buildLoopTicketTools({ userId: 'u1', loopId: OWN, executionId: 'exec-1' });
  const big = { id: 't-big', loopId: OWN, stage: 'todo', status: 'open', dependencies: [DEP], priority: 'p1' };

  beforeEach(() => {
    let n = 0;
    items.create.mockImplementation(async (doc: Record<string, unknown>) => ({ id: `child-${n++}`, ...doc }));
    items.findByIdForUser.mockResolvedValue(big);
    items.findManyByIdsForUser.mockResolvedValue([{ id: DEP, status: 'open', dependencies: [] }]);
  });

  it('creates the children with their priorities and resolved sibling deps, then parks the ticket as an epic', async () => {
    const result = JSON.parse(
      await run(tools(), 'loop_ticket_split', {
        id: 't-big',
        children: [
          { title: 'Schema', priority: 'p0' },
          { title: 'API', priority: 'p1', dependencies: ['$0'] },
          { title: 'UI', priority: 'p2', dependencies: ['$0', '$1'], stage: 'doing' },
        ],
      })
    );
    expect(items.create).toHaveBeenCalledTimes(3);
    expect(
      items.create.mock.calls.map(([doc]) => [doc.title, doc.priority, doc.prioritySetBy, doc.dependencies])
    ).toEqual([
      ['Schema', 'p0', 'agent', [DEP]],
      ['API', 'p1', 'agent', [DEP, 'child-0']],
      ['UI', 'p2', 'agent', [DEP, 'child-0', 'child-1']],
    ]);
    expect(items.create.mock.calls[2][0]).toMatchObject({ stage: 'doing', status: 'open', loopId: OWN });
    expect(items.updateForUser).toHaveBeenCalledWith(
      't-big',
      'u1',
      expect.objectContaining({
        status: 'blocked',
        blockedOn: 'dependencies',
        dependencies: ['child-0', 'child-1', 'child-2'],
        epic: true,
        statusReason: 'Epic: waiting on 3 child tickets',
        priority: null,
      }),
      'open'
    );
    expect(result).toMatchObject({ children: ['child-0', 'child-1', 'child-2'], epic: { epic: true } });
  });

  it('writes nothing for invalid input', async () => {
    const attempt = (children: unknown) => run(tools(), 'loop_ticket_split', { id: 't-big', children });
    expect(await attempt([{ title: 'Only one', priority: 'p1' }])).toMatch(/2 to 20/);
    expect(await attempt([{ title: 'A', priority: 'p1' }, { title: 'B' }])).toMatch(
      /children\[1\].priority is required/
    );
    expect(
      await attempt([
        { title: 'A', priority: 'p1', dependencies: ['$1'] },
        { title: 'B', priority: 'p1' },
      ])
    ).toMatch(/earlier children/);
    expect(
      await attempt([
        { title: 'A', priority: 'p1' },
        { title: '', priority: 'p1' },
      ])
    ).toMatch(/^Error/);
    items.findByIdForUser.mockResolvedValue({ ...big, status: 'blocked', epic: true });
    expect(
      await attempt([
        { title: 'A', priority: 'p1' },
        { title: 'B', priority: 'p1' },
      ])
    ).toMatch(/only an open/);
    items.findByIdForUser.mockResolvedValue(big);
    expect(
      await attempt([
        { title: 'A', priority: 'p1', stage: 'done' },
        { title: 'B', priority: 'p1' },
      ])
    ).toMatch(/children\[0\] cannot start in the last stage/);
    // A child waiting on the epic it unblocks would never be ready.
    const EPIC = '507f1f77bcf86cd799439022';
    items.findByIdForUser.mockResolvedValue({ ...big, id: EPIC });
    expect(
      await attempt([
        { title: 'A', priority: 'p1', dependencies: [EPIC] },
        { title: 'B', priority: 'p1' },
      ])
    ).toMatch(/cannot depend on itself/);
    expect(items.create).not.toHaveBeenCalled();
    expect(items.updateForUser).not.toHaveBeenCalled();
  });

  it('soft-deletes the children when the ticket changed before it could be parked', async () => {
    items.updateForUser.mockResolvedValue(null);
    const result = await run(tools(), 'loop_ticket_split', {
      id: 't-big',
      children: [
        { title: 'A', priority: 'p1' },
        { title: 'B', priority: 'p2' },
      ],
    });
    expect(result).toMatch(/changed while splitting/);
    expect(items.softDeleteForUser.mock.calls).toEqual([
      ['child-0', 'u1'],
      ['child-1', 'u1'],
    ]);
  });

  it('reports the original error when the cleanup fails too', async () => {
    items.updateForUser.mockResolvedValue(null);
    items.softDeleteForUser.mockRejectedValue(new Error('db down'));
    const result = await run(tools(), 'loop_ticket_split', {
      id: 't-big',
      children: [
        { title: 'A', priority: 'p1' },
        { title: 'B', priority: 'p2' },
      ],
    });
    expect(result).toMatch(/changed while splitting/);
    expect(items.softDeleteForUser.mock.calls).toEqual([
      ['child-0', 'u1'],
      ['child-1', 'u1'],
    ]);
  });
});
