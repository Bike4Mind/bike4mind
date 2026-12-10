import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';
import { createMocks } from 'node-mocks-http';
import { AbilityBuilder, createMongoAbility } from '@casl/ability';
import { accessibleBy } from '@casl/mongoose';
import errorHandler from '@server/middlewares/errorHandler';

/**
 * GET /api/feedback - server-side filter/projection/pagination over FeedbackModel. The CASL
 * ability rules ARE the scope (accessibleBy narrows to {} for an admin's unconditional read grant,
 * or to an ownership filter for anyone else); free-text search resolves through the TTL'd
 * FeedbackTextModel sibling, since `content` does not live on the report itself.
 */

const mockRefs = vi.hoisted(() => ({
  getHandler: null as null | ((req: unknown, res: unknown) => unknown),
}));

const { mockRecordFeedbackRead } = vi.hoisted(() => ({ mockRecordFeedbackRead: vi.fn() }));

vi.mock('@server/admin/ai/feedbackTriage', () => ({ triageFeedback: vi.fn().mockResolvedValue(undefined) }));
vi.mock('@server/admin/ai/feedbackVisibility', () => ({ feedbackAiVisible: vi.fn().mockResolvedValue(false) }));

vi.mock('@server/middlewares/baseApi', () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const chain: any = {
    use: () => chain,
    get: (fn: unknown) => {
      mockRefs.getHandler = fn as (req: unknown, res: unknown) => unknown;
      return chain;
    },
    post: () => chain,
  };
  return { baseApi: () => chain };
});

const mockListDocs = vi.fn<() => unknown[]>(() => []);
const mockSelect = vi.fn();
const mockSort = vi.fn();
const mockSkip = vi.fn();
const mockLimit = vi.fn();
// The route chains .select().sort().skip().limit() before awaiting, so the mock has to be a
// thenable query rather than a resolved array - mirrors redaction.test.ts's harness.
const mockFind = vi.fn((_filter: unknown) => {
  const query = {
    select: (...args: unknown[]) => {
      mockSelect(...args);
      return query;
    },
    sort: (...args: unknown[]) => {
      mockSort(...args);
      return query;
    },
    skip: (...args: unknown[]) => {
      mockSkip(...args);
      return query;
    },
    limit: (...args: unknown[]) => {
      mockLimit(...args);
      return query;
    },
    then: (resolve: (docs: unknown[]) => unknown) => resolve(mockListDocs()),
  };
  return query;
});
const mockCountDocuments = vi.fn().mockResolvedValue(0);
const mockDistinct = vi.fn().mockResolvedValue([]);

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function FeedbackModelMock(this: any, data: unknown) {
  Object.assign(this, data);
}
FeedbackModelMock.find = mockFind;
FeedbackModelMock.countDocuments = mockCountDocuments;
FeedbackModelMock.distinct = mockDistinct;

// The route chains .select('_id').lean() off FeedbackTextModel.find before awaiting it.
const mockTextFind = vi.fn().mockReturnValue({ select: () => ({ lean: vi.fn().mockResolvedValue([]) }) });

vi.mock('@bike4mind/database', () => ({
  FeedbackModel: FeedbackModelMock,
  FeedbackTextModel: { find: (...args: unknown[]) => mockTextFind(...args) },
  User: {},
  adminSettingsRepository: {},
}));

vi.mock('@bike4mind/utils', () => ({
  escapeRegex: (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),
  getSettingsMap: vi.fn().mockResolvedValue({}),
  getSettingsValue: vi.fn(),
}));

// The audit write pulls the admin audit chain; feedbackReadAudit.test.ts covers it.
vi.mock('@server/utils/feedbackReadAudit', () => ({ recordFeedbackRead: mockRecordFeedbackRead }));
vi.mock('@bike4mind/server-utils/utils/analyticsLog', () => ({ logEvent: vi.fn() }));
vi.mock('@bike4mind/server-utils/integrations/slack/slack', () => ({ postFeedbackToSlack: vi.fn() }));
vi.mock('@bike4mind/server-utils/utils/eventBus', () => ({ EmailEvents: { Send: { publish: vi.fn() } } }));
vi.mock('@bike4mind/server-utils/utils/config', () => ({ Config: { STAGE: 'production' } }));
vi.mock('@bike4mind/observability', () => ({ Logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() } }));
vi.mock('@bike4mind/server-utils/utils/cloudwatch', async () => {
  const actual = await vi.importActual<typeof import('@bike4mind/server-utils/utils/cloudwatch')>(
    '@bike4mind/server-utils/utils/cloudwatch'
  );
  return {
    recordFeedbackDeliverySuccess: vi.fn(),
    recordFeedbackDeliveryFailure: vi.fn(),
    recordFeedbackDeliverySkipped: vi.fn(),
    ALARM_WORTHY_SKIP_REASONS: actual.ALARM_WORTHY_SKIP_REASONS,
  };
});

// The page bounds are shared with the client (the CSV export pages at exactly the maximum), so
// they live in common; only the projection allowlist belongs to the route.
import { FEEDBACK_LIST_DEFAULT_LIMIT, FEEDBACK_LIST_MAX_LIMIT } from '@bike4mind/common';
import { FEEDBACK_LIST_FIELDS } from '../index';

/**
 * Built inline rather than imported from packages/server-utils/src/auth/ability.ts, which pulls an unresolvable
 * `tldts` transitive dependency under this vitest setup. MUST STAY IN SYNC with the admin feedback
 * rules there: an unconditional read grant is what makes accessibleBy narrow to {}.
 */
const adminAbility = () => {
  const { can, build } = new AbilityBuilder(createMongoAbility);
  can('read', FeedbackModelMock);
  return build();
};

const ownAbility = (userId: string) => {
  const { can, build } = new AbilityBuilder(createMongoAbility);
  can('read', FeedbackModelMock, { userId });
  return build();
};

const stubLogger = () => {
  const logger: Record<string, unknown> = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  logger.withMetadata = vi.fn(() => logger);
  return logger;
};

function buildRequest(query: Record<string, unknown>, ability: unknown) {
  const { req, res } = createMocks({ method: 'GET', query });
  (req as unknown as { ability: unknown }).ability = ability;
  (req as unknown as { logger: unknown }).logger = stubLogger();
  (req as unknown as { requestId: string }).requestId = 'test-request-id';
  return { req, res };
}

// Mirrors the real onError wiring in baseApi's next-connect router (errorHandler is the router's
// onError), so a thrown validation error is asserted as the actual HTTP response the app would
// send, not just an uncaught rejection - this test bypasses baseApi's real router entirely.
const runHandler = async (req: unknown, res: unknown) => {
  try {
    await mockRefs.getHandler!(req, res);
  } catch (error) {
    errorHandler(error, req as Parameters<typeof errorHandler>[1], res as Parameters<typeof errorHandler>[2]);
  }
};

describe('GET /api/feedback', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockListDocs.mockReturnValue([]);
    mockCountDocuments.mockResolvedValue(0);
    mockDistinct.mockResolvedValue([]);
    mockRecordFeedbackRead.mockResolvedValue(undefined);
    mockTextFind.mockReturnValue({ select: () => ({ lean: vi.fn().mockResolvedValue([]) }) });
  });

  it('maps page and limit to skip and limit on the query', async () => {
    const { req, res } = buildRequest({ page: '3', limit: '10' }, adminAbility());
    await runHandler(req, res);

    expect(mockSkip).toHaveBeenCalledWith(20);
    expect(mockLimit).toHaveBeenCalledWith(10);
  });

  it('defaults to page 1 and the default limit with no query params', async () => {
    const { req, res } = buildRequest({}, adminAbility());
    await runHandler(req, res);

    expect(mockSkip).toHaveBeenCalledWith(0);
    expect(mockLimit).toHaveBeenCalledWith(FEEDBACK_LIST_DEFAULT_LIMIT);
    const body = res._getJSONData();
    expect(body.page).toBe(1);
    expect(body.limit).toBe(FEEDBACK_LIST_DEFAULT_LIMIT);
  });

  it('rejects a limit above FEEDBACK_LIST_MAX_LIMIT with a 422, not a 400', async () => {
    const { req, res } = buildRequest({ limit: String(FEEDBACK_LIST_MAX_LIMIT + 1) }, adminAbility());
    await runHandler(req, res);

    // ListFeedbackQuerySchema.parse throws a ZodError, which errorHandler maps to
    // UnprocessableEntityError (422) - see server/middlewares/errorHandler.ts.
    expect(res._getStatusCode()).toBe(422);
    expect(mockFind).not.toHaveBeenCalled();
  });

  // FeedbackModel.organizationId is ObjectId-typed, so an unchecked value would reach the query and
  // throw a CastError, which errorHandler leaves as a 500 at `error` (only an `_id` cast is a 404).
  it('rejects a malformed organizationId with a 422 logged at warn, before any query runs', async () => {
    const { req, res } = buildRequest({ organizationId: 'junk' }, adminAbility());
    await runHandler(req, res);

    expect(res._getStatusCode()).toBe(422);
    expect(mockFind).not.toHaveBeenCalled();
    expect(mockCountDocuments).not.toHaveBeenCalled();

    const { logger } = req as unknown as { logger: Record<string, Mock> };
    expect(logger.warn).toHaveBeenCalled();
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('ANDs a valid organizationId into the filter', async () => {
    const organizationId = '64b7f9c2a1e4d3b2c1a0f9e8';
    const { req, res } = buildRequest({ organizationId }, adminAbility());
    await runHandler(req, res);

    expect(res._getStatusCode()).toBe(200);
    const findFilter = mockFind.mock.calls[0][0] as { $and: unknown[] };
    expect(findFilter.$and).toContainEqual({ organizationId });
  });

  it('projects only the list allowlist, never promptMeta', async () => {
    const { req, res } = buildRequest({}, adminAbility());
    await runHandler(req, res);

    expect(mockSelect).toHaveBeenCalledWith(FEEDBACK_LIST_FIELDS);
    const selected = mockSelect.mock.calls[0][0] as string;
    expect(selected).not.toContain('promptMeta');
    // Named here rather than compared to the constant: dropping the field would blank the chips and CSV columns.
    expect(selected.split(' ')).toContain('clientContext');
  });

  it('shows the owner fields to staff only', async () => {
    const reporter = buildRequest({}, ownAbility('user-1'));
    await runHandler(reporter.req, reporter.res);
    expect((mockSelect.mock.calls[0][0] as string).split(' ')).not.toContain('assigneeId');

    const staff = buildRequest({}, adminAbility());
    (staff.req as unknown as { user: unknown }).user = { id: 'admin-1', isAdmin: true };
    await runHandler(staff.req, staff.res);
    expect((mockSelect.mock.calls[1][0] as string).split(' ')).toEqual(
      expect.arrayContaining(['assigneeId', 'assignedAt', 'escalationLevel'])
    );
  });

  it('returns exactly items/total/page/limit, sourced from countDocuments', async () => {
    mockListDocs.mockReturnValue([]);
    mockCountDocuments.mockResolvedValue(7);

    const { req, res } = buildRequest({ page: '2', limit: '5' }, adminAbility());
    await runHandler(req, res);

    const body = res._getJSONData();
    expect(Object.keys(body).sort()).toEqual(['items', 'limit', 'page', 'total']);
    expect(body.total).toBe(7);
    expect(body.page).toBe(2);
    expect(body.limit).toBe(5);
  });

  it('skips the organization facet entirely unless the caller asks for it', async () => {
    const { req, res } = buildRequest({ page: '1', limit: '5' }, adminAbility());
    await runHandler(req, res);

    // `readable` is {} for an admin, so this distinct is a full-collection scan on an unindexed
    // field. It must not ride along on the paged list, the export loop, or the per-session read.
    expect(mockDistinct).not.toHaveBeenCalled();
    expect(res._getJSONData()).not.toHaveProperty('organizations');
  });

  it('returns the organization facet when includeOrganizations is requested', async () => {
    mockDistinct.mockResolvedValue(['Beta', 'Acme']);

    const { req, res } = buildRequest({ includeOrganizations: 'true' }, adminAbility());
    await runHandler(req, res);

    expect(mockDistinct).toHaveBeenCalledTimes(1);
    expect(res._getJSONData().organizations).toEqual(['Acme', 'Beta']);
  });

  it('treats includeOrganizations=false as off rather than as a truthy string', async () => {
    const { req, res } = buildRequest({ includeOrganizations: 'false' }, adminAbility());
    await runHandler(req, res);

    // The param crosses the wire as a string, so a coercing boolean schema would read "false" as
    // true and reinstate the scan for exactly the caller that opted out of it.
    expect(res._getStatusCode()).toBe(200);
    expect(mockDistinct).not.toHaveBeenCalled();
    expect(res._getJSONData()).not.toHaveProperty('organizations');
  });

  it('serves only the organization facet on facetsOnly, reading and auditing no rows', async () => {
    mockDistinct.mockResolvedValue(['Beta', 'Acme']);

    const { req, res } = buildRequest({ facetsOnly: 'true', page: '2', limit: '7' }, adminAbility());
    await runHandler(req, res);

    expect(res._getStatusCode()).toBe(200);
    expect(res._getJSONData()).toEqual({ items: [], total: 0, page: 2, limit: 7, organizations: ['Acme', 'Beta'] });
    expect(mockDistinct).toHaveBeenCalledTimes(1);
    expect(mockFind).not.toHaveBeenCalled();
    expect(mockCountDocuments).not.toHaveBeenCalled();
    expect(mockRecordFeedbackRead).not.toHaveBeenCalled();
  });

  it('keeps the ownership filter on a nonadmin facets-only query', async () => {
    mockDistinct.mockResolvedValue(['Own organization']);
    const ability = ownAbility('user-1');
    const { req, res } = buildRequest({ facetsOnly: 'true' }, ability);
    await runHandler(req, res);
    const readable = accessibleBy(ability, 'read').ofType(FeedbackModelMock);
    expect(JSON.stringify(readable)).toContain('user-1');
    expect(mockDistinct).toHaveBeenCalledWith('organization', readable);
    expect(mockFind).not.toHaveBeenCalled();
    expect(mockRecordFeedbackRead).not.toHaveBeenCalled();
    expect(res._getJSONData().organizations).toEqual(['Own organization']);
  });

  it('reads rows as usual when facetsOnly is false', async () => {
    const { req, res } = buildRequest({ facetsOnly: 'false' }, adminAbility());
    await runHandler(req, res);

    expect(mockFind).toHaveBeenCalledTimes(1);
    expect(mockRecordFeedbackRead).toHaveBeenCalledTimes(1);
    expect(mockDistinct).not.toHaveBeenCalled();
  });

  it('computes the organization facet over the accessible set, not the org-filtered set', async () => {
    const { req, res } = buildRequest({ organization: 'acme', includeOrganizations: 'true' }, adminAbility());
    await runHandler(req, res);

    // Selecting an org must not prune the dropdown that selected it: distinct() has to see every
    // organization the caller can access, so it takes the unfiltered accessible-set query.
    const distinctFilter = mockDistinct.mock.calls[0][1];
    expect(JSON.stringify(distinctFilter)).not.toContain('acme');

    const findFilter = mockFind.mock.calls[0][0] as { $and: unknown[] };
    expect(JSON.stringify(findFilter.$and)).toContain('acme');
  });

  it('narrows a non-admin caller to their own records via the ability, not a hand-written filter', async () => {
    const ability = ownAbility('user-1');
    const { req, res } = buildRequest({}, ability);
    await runHandler(req, res);

    // Read the real shape accessibleBy produces for this ability rather than assuming one - the
    // route's `readable` clause is exactly this value.
    const expectedReadable = accessibleBy(ability, 'read').ofType(FeedbackModelMock);
    const findFilter = mockFind.mock.calls[0][0] as { $and: unknown[] };
    expect(findFilter.$and[0]).toEqual(expectedReadable);
    expect(JSON.stringify(expectedReadable)).toContain('user-1');
  });

  it('ANDs sessionId, subject and userId into the filter - the clause set the in-thread chip reads', async () => {
    const { req, res } = buildRequest({ sessionId: 'session-1', subject: 'turn', userId: 'user-1' }, adminAbility());
    await runHandler(req, res);

    const findFilter = mockFind.mock.calls[0][0] as { $and: unknown[] };
    expect(findFilter.$and).toContainEqual({ sessionId: 'session-1' });
    expect(findFilter.$and).toContainEqual({ subject: 'turn' });
    expect(findFilter.$and).toContainEqual({ userId: 'user-1' });
  });

  it('ANDs the type filter in as an $in over the picked types', async () => {
    const { req, res } = buildRequest({ type: ['Bug', 'Thumbs Down'] }, adminAbility());
    await runHandler(req, res);

    const findFilter = mockFind.mock.calls[0][0] as { $and: unknown[] };
    expect(findFilter.$and).toContainEqual({ type: { $in: ['Bug', 'Thumbs Down'] } });
  });

  it('lets the Feedback type also match reports that carry no type', async () => {
    const { req, res } = buildRequest({ type: 'Feedback' }, adminAbility());
    await runHandler(req, res);

    const findFilter = mockFind.mock.calls[0][0] as { $and: unknown[] };
    expect(findFilter.$and).toContainEqual({ type: { $in: ['Feedback', null] } });
  });

  it('ANDs a received window in as an exclusive lower bound on createdAt', async () => {
    vi.useFakeTimers({ now: new Date('2026-11-11T12:00:00.000Z'), toFake: ['Date'] });
    try {
      const { req, res } = buildRequest({ received: '7d' }, adminAbility());
      await runHandler(req, res);
    } finally {
      vi.useRealTimers();
    }

    const findFilter = mockFind.mock.calls[0][0] as { $and: unknown[] };
    expect(findFilter.$and).toContainEqual({ createdAt: { $gt: new Date('2026-11-04T12:00:00.000Z') } });
  });

  it('rejects an unknown received window with a 422 before any query runs', async () => {
    const { req, res } = buildRequest({ received: '90d' }, adminAbility());
    await runHandler(req, res);

    expect(res._getStatusCode()).toBe(422);
    expect(mockFind).not.toHaveBeenCalled();
  });

  it('ANDs a custom created range in with both ends inclusive', async () => {
    const { req, res } = buildRequest(
      { createdFrom: '2026-11-01T07:00:00.000Z', createdTo: '2026-11-08T06:59:59.999Z' },
      adminAbility()
    );
    await runHandler(req, res);

    const findFilter = mockFind.mock.calls[0][0] as { $and: unknown[] };
    expect(findFilter.$and).toContainEqual({
      createdAt: { $gte: new Date('2026-11-01T07:00:00.000Z'), $lte: new Date('2026-11-08T06:59:59.999Z') },
    });
  });

  it('accepts an open-ended created range', async () => {
    const { req, res } = buildRequest({ createdFrom: '2026-11-01T07:00:00.000Z' }, adminAbility());
    await runHandler(req, res);

    const findFilter = mockFind.mock.calls[0][0] as { $and: unknown[] };
    expect(findFilter.$and).toContainEqual({ createdAt: { $gte: new Date('2026-11-01T07:00:00.000Z') } });
  });

  it('rejects a created range whose start is after its end with a 422 before any query runs', async () => {
    const { req, res } = buildRequest(
      { createdFrom: '2026-11-08T00:00:00.000Z', createdTo: '2026-11-01T00:00:00.000Z' },
      adminAbility()
    );
    await runHandler(req, res);

    expect(res._getStatusCode()).toBe(422);
    expect(mockFind).not.toHaveBeenCalled();
  });

  it('rejects a created bound that is not an ISO instant with a 422', async () => {
    const { req, res } = buildRequest({ createdFrom: '2026-11-01' }, adminAbility());
    await runHandler(req, res);

    expect(res._getStatusCode()).toBe(422);
    expect(mockFind).not.toHaveBeenCalled();
  });

  it.each([
    ['true', true],
    ['false', false],
  ])('maps hasComment=%s to an equality on contentStored', async (hasComment, contentStored) => {
    const { req, res } = buildRequest({ hasComment }, adminAbility());
    await runHandler(req, res);

    const findFilter = mockFind.mock.calls[0][0] as { $and: unknown[] };
    expect(findFilter.$and).toContainEqual({ contentStored });
  });

  it('rejects a hasComment value other than true or false with a 422', async () => {
    const { req, res } = buildRequest({ hasComment: 'yes' }, adminAbility());
    await runHandler(req, res);

    expect(res._getStatusCode()).toBe(422);
    expect(mockFind).not.toHaveBeenCalled();
  });

  it('rejects a type outside FeedbackType with a 422 before any query runs', async () => {
    const { req, res } = buildRequest({ type: 'Spam' }, adminAbility());
    await runHandler(req, res);

    expect(res._getStatusCode()).toBe(422);
    expect(mockFind).not.toHaveBeenCalled();
  });

  it('does NOT narrow to the caller without an explicit userId, even for an admin', async () => {
    const { req, res } = buildRequest({ sessionId: 'session-1', subject: 'turn' }, adminAbility());
    await runHandler(req, res);

    // An admin's CASL clause is {}, so ownership scoping is the caller's job, not the route's.
    // This is why the in-thread annotation read sends userId (app/hooks/data/feedback.ts) - without
    // it an admin opening a shared session sees someone else's report as "You reported this".
    const findFilter = mockFind.mock.calls[0][0] as { $and: unknown[] };
    expect(JSON.stringify(findFilter.$and)).not.toContain('userId');
  });

  // Drives the real errorHandler: an untyped throw here would be a 500 logged at `error`.
  it('reports a missing ability as a typed 404 logged at warn, not an untyped 500', async () => {
    const { req, res } = buildRequest({}, undefined);
    await runHandler(req, res);

    expect(res._getStatusCode()).toBe(404);
    expect(res._getJSONData().error).toBe('Ability not found');

    const { logger } = req as unknown as { logger: Record<string, Mock> };
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('404'));
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('resolves free-text search through the FeedbackText sibling and filters by matching ids', async () => {
    mockTextFind.mockReturnValue({
      select: () => ({ lean: vi.fn().mockResolvedValue([{ _id: 'match-1' }, { _id: 'match-2' }]) }),
    });

    const { req, res } = buildRequest({ search: 'crash' }, adminAbility());
    await runHandler(req, res);

    expect(mockTextFind).toHaveBeenCalledWith({ content: expect.any(RegExp) });
    expect(mockTextFind.mock.calls[0][0].content.source).toContain('crash');

    const findFilter = mockFind.mock.calls[0][0] as { $and: unknown[] };
    const serialized = JSON.stringify(findFilter.$and);
    expect(serialized).toContain('match-1');
    expect(serialized).toContain('match-2');
  });

  describe('audit of staff reads', () => {
    it('records the page it is about to serve, with the ids and the filters that produced it', async () => {
      mockListDocs.mockReturnValue([
        { id: 'f1', userId: 'reporter-1', toJSON: () => ({ id: 'f1' }) },
        { id: 'f2', userId: 'reporter-2', toJSON: () => ({ id: 'f2' }) },
      ]);

      const { req, res } = buildRequest({ search: 'crash', page: '2', limit: '5' }, adminAbility());
      await runHandler(req, res);

      expect(mockRecordFeedbackRead).toHaveBeenCalledTimes(1);
      const [auditedReq, reports, details] = mockRecordFeedbackRead.mock.calls[0];
      expect(auditedReq).toBe(req);
      expect(reports).toEqual([
        { id: 'f1', userId: 'reporter-1' },
        { id: 'f2', userId: 'reporter-2' },
      ]);
      expect(details).toMatchObject({ page: 2, limit: 5, search: 'crash' });
    });

    it('fails the request and serves no items when the audit write fails', async () => {
      mockListDocs.mockReturnValue([{ id: 'f1', userId: 'reporter-1', toJSON: () => ({ id: 'f1' }) }]);
      mockRecordFeedbackRead.mockRejectedValue(new Error('audit store down'));

      const { req, res } = buildRequest({}, adminAbility());
      await runHandler(req, res);

      expect(res._getStatusCode()).toBe(500);
      expect(res._getData()).not.toContain('f1');
    });
  });
});
