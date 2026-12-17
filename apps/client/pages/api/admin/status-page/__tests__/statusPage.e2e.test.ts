// @vitest-environment node
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import { createMocks, type RequestMethod } from 'node-mocks-http';
import { UnauthorizedError, ADMIN_AUDIT_CATALOGUE } from '@bike4mind/common';
import { STATUS_STEP_UP_WINDOW_MS } from '@bike4mind/common/status';
import {
  OAuthClientModel,
  Organization,
  SideAppAlertState,
  StatusComponent,
  StatusCronHeartbeat,
  StatusExternalTransition,
  StatusHistoryCorrection,
  StatusIncident,
  StatusOverride,
  StatusProbeResult,
  StatusProbeState,
  StatusProduct,
  StatusRunState,
  StatusSnapshot,
  STATUS_RUN_STATE_ID,
} from '@bike4mind/database';
import {
  createMongoReplSet,
  settleAutoIndexBuilds,
  MONGO_TEST_TIMEOUT_MS,
} from '../../../../../../../packages/database/src/__test__/createMongoServer';
import { ensureRunState } from '@bike4mind/server-utils/status/leases';
import { createMongoPublisher } from '@bike4mind/server-utils/status/publish/mongoPublisher';
import type { StatusPublisher } from '@bike4mind/server-utils/status/publish/types';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });

const h = vi.hoisted(() => ({
  audit: [] as { action: string; target: { kind: string; id: string; displayName: string }; [key: string]: unknown }[],
  auditFailure: null as Error | null,
  stepUp: { done: true, calls: [] as unknown[] },
  publishers: [] as unknown[],
  clockStepMs: 0,
  clockNow: 0,
  rateLimits: [] as unknown[],
  csrfWired: 0,
  domainFetch: null as null | ((url: string) => Promise<Response>),
}));

vi.mock('@server/middlewares/baseApi', () => ({
  // Runs the `.use` middlewares and then the method's handler, applying the auth mode the route declares.
  baseApi: (config: { auth: unknown }) => {
    const handlers: Record<string, (req: unknown, res: unknown) => unknown> = {};
    const middlewares: ((req: unknown, res: unknown, next: () => void) => unknown)[] = [];
    const chain: Record<string, unknown> = Object.assign(
      async (req: { method?: string; user?: unknown; apiKeyInfo?: unknown }, res: unknown) => {
        if (config.auth === 'jwtOnly' && req.apiKeyInfo) throw new UnauthorizedError('API keys are not accepted');
        if (config.auth && !req.user) throw new UnauthorizedError('Authentication required');
        for (const middleware of middlewares) await middleware(req, res, () => undefined);
        return handlers[req.method ?? 'GET']?.(req, res);
      },
      {
        use: (middleware: (typeof middlewares)[number]) => (middlewares.push(middleware), chain),
        get: (fn: (typeof handlers)[string]) => ((handlers.GET = fn), chain),
        post: (fn: (typeof handlers)[string]) => ((handlers.POST = fn), chain),
        patch: (fn: (typeof handlers)[string]) => ((handlers.PATCH = fn), chain),
        delete: (fn: (typeof handlers)[string]) => ((handlers.DELETE = fn), chain),
      }
    );
    return chain;
  },
}));
vi.mock('@server/middlewares/csrfProtection', () => ({
  csrfProtection: () => {
    h.csrfWired += 1;
    return (_req: unknown, _res: unknown, next: () => void) => next();
  },
}));
vi.mock('@bike4mind/server-utils/middlewares/rateLimit', () => ({
  rateLimit: (options: unknown) => {
    h.rateLimits.push(options);
    return (_req: unknown, _res: unknown, next: () => void) => next();
  },
}));
vi.mock('@server/auth/stepUp', () => ({
  requireStepUp: async (_req: unknown, options: unknown) => {
    h.stepUp.calls.push(options);
    if (!h.stepUp.done) {
      const { ForbiddenError: Forbidden } = await import('@bike4mind/common');
      throw new Forbidden('Recent verification required', { code: 'step_up_required' });
    }
  },
}));
vi.mock('@bike4mind/server-utils/utils/adminAudit', () => ({
  recordAdminActionFromRequest: async (_req: unknown, input: (typeof h.audit)[number]) => {
    if (h.auditFailure) throw h.auditFailure;
    h.audit.push(input);
    return null;
  },
}));
vi.mock('@server/admin/statusPage/opsSignalsSources', () => ({
  OPS_SIGNAL_SOURCES: {
    queues: async () => ({
      items: [
        {
          label: 'image-generation',
          displayName: 'Image generation',
          application: 'Images',
          deployed: true,
          deadLetters: 3,
          oldestAgeSec: 120,
        },
      ],
    }),
    ecs: async () => {
      throw new Error('AccessDenied');
    },
    breakers: async () => ({ items: [] }),
    alarms: async () => ({ items: [{ name: 'dlq-x-messages', since: '2026-12-04T09:00:00.000Z' }], total: 4 }),
  },
}));
vi.mock('@bike4mind/server-utils/status/environment', () => {
  const page = {
    title: 'Status',
    appUrl: 'https://app.example.com',
    statusPageUrl: 'https://status.example.com',
    linkHosts: ['app.example.com'],
    supportEmail: null,
  };
  return {
    createStatusEnvironment: () => ({
      page: () => page,
      settings: async () => ({ enabled: true, vendorFeedsEnabled: false, serverStatus: null }),
      deriveContext: async () => ({
        selfHost: false,
        signInStrategies: [],
        integrations: [],
        modelBackends: [],
        billingConfigured: false,
        mediaConfigured: false,
        notificationsConfigured: false,
        mailProbed: false,
        filesProbed: false,
        agentQueueProbed: false,
        realtimeAlarmsProbed: false,
        probedSites: [],
      }),
      probes: () => ({
        fetch: async () => new Response('ok', { status: 200 }),
        vendorFetch: async (input: RequestInfo | URL) =>
          h.domainFetch ? h.domainFetch(String(input)) : new Response('ok', { status: 200 }),
        appHealthUrl: 'https://app.example.com/api/health',
        chatCompletionBaseUrl: null,
        wsGatewayHealthUrl: null,
        mail: null,
        generationJobs: null,
        files: null,
        agentQueue: null,
        realtimeAlarms: null,
        sites: { website: null, docs: null },
        latestIntegrationHealth: async () => null,
      }),
      publishers: () => h.publishers,
      breakGlassSource: () => null,
      publishRuntime: async () => ({
        clock: () => new Date(Date.now() + (h.clockNow += h.clockStepMs)),
        publishers: h.publishers,
        page,
        probes: [],
      }),
    }),
  };
});

import overviewRoute from '../overview';
import componentsRoute from '../components/index';
import componentRoute from '../components/[slug]';
import overrideRoute from '../components/[slug]/override';
import correctionRoute from '../components/[slug]/history-correction';
import incidentsRoute from '../incidents/index';
import incidentRoute from '../incidents/[id]/index';
import publishDraftRoute from '../incidents/[id]/publish';
import updatesRoute from '../incidents/[id]/updates';
import resolveRoute from '../incidents/[id]/resolve';
import reopenRoute from '../incidents/[id]/reopen';
import notesRoute from '../incidents/[id]/notes';
import postmortemRoute from '../incidents/[id]/postmortem';
import retractRoute from '../incidents/[id]/retract';
import probeRoute from '../probes/[probeKey]';
import previewRoute from '../preview';
import publishRoute from '../publish';
import runChecksRoute from '../run-checks';
import opsSignalsRoute from '../ops-signals';
import productsRoute from '../products/index';
import productRoute from '../products/[key]/index';
import productEgressRoute from '../products/[key]/egress';
import productPublishRoute from '../products/[key]/publish';
import databaseRoute from '../database';

let database: Awaited<ReturnType<typeof createMongoReplSet>>;
beforeAll(async () => {
  database = await createMongoReplSet();
  await mongoose.connect(database.getUri(), { autoIndex: false });
  await settleAutoIndexBuilds(mongoose);
  await StatusComponent.syncIndexes();
  await StatusIncident.syncIndexes();
  await StatusProduct.syncIndexes();
  await Organization.create({
    name: 'Customer org',
    personal: false,
    userId: ORG_ADMIN.id,
    adminUserIds: [ORG_ADMIN.id],
  });
});
afterAll(async () => {
  await mongoose.disconnect();
  await database.stop();
});

const FULL_ADMIN = { id: 'a'.repeat(24), name: 'Full', username: 'full', isAdmin: true, sid: 's1' };
const DELEGATE = {
  id: 'b'.repeat(24),
  name: 'Delegate',
  username: 'delegate',
  isAdmin: false,
  adminPermissions: ['status:manage'],
  sid: 's2',
};
const SUPPORT = { id: 'c'.repeat(24), isAdmin: false, adminPermissions: ['support:read'], sid: 's3' };
const ORG_ADMIN = {
  id: 'd'.repeat(24),
  isAdmin: false,
  adminPermissions: [],
  sid: 's4',
  organizationId: 'e'.repeat(24),
};

const COMPONENT_WRITES = [componentRoute, overrideRoute, correctionRoute];

type Route = (req: unknown, res: unknown) => Promise<unknown>;
interface Reply {
  status: number;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- any: route bodies differ per endpoint and tests index them freely
  body: Record<string, any>;
}

async function call(
  route: unknown,
  method: RequestMethod,
  user: object | undefined,
  options: { query?: Record<string, string>; body?: Record<string, unknown>; apiKey?: boolean } = {}
): Promise<Reply> {
  const { req, res } = createMocks({ method, query: options.query, body: options.body });
  Object.assign(req, {
    user,
    logger: { error: vi.fn() },
    ...(options.apiKey ? { apiKeyInfo: { scopes: ['admin:*'] } } : {}),
  });
  const slug = options.query?.slug;
  if (slug && options.body && !('version' in options.body) && COMPONENT_WRITES.includes(route as never)) {
    const stored = await StatusComponent.findOne({ publicSlug: slug }).lean();
    options.body.version = stored?.version ?? 1;
    req.body = options.body;
  }
  try {
    await (route as Route)(req, res);
  } catch (error) {
    const failure = error as { statusCode?: number; message: string; additionalInfo?: Record<string, unknown> };
    if (failure.statusCode === undefined) throw error;
    return { status: failure.statusCode, body: { message: failure.message, ...failure.additionalInfo } };
  }
  return { status: res.statusCode, body: res._getJSONData() };
}

const storedSummary = async () => {
  const doc = await StatusSnapshot.findOne({ key: 'summary.json' }).lean();
  return doc
    ? (JSON.parse(doc.body) as {
        activeIncidents: { id: string; status: string; impact: string }[];
        components: { slug: string; state: string }[];
      })
    : null;
};

beforeEach(async () => {
  h.audit.length = 0;
  h.auditFailure = null;
  h.stepUp.done = true;
  h.stepUp.calls.length = 0;
  h.publishers = [createMongoPublisher()];
  h.clockStepMs = 0;
  h.clockNow = 0;
  h.domainFetch = null;
  await Promise.all([
    StatusComponent.deleteMany({}),
    StatusIncident.deleteMany({}),
    StatusProduct.deleteMany({}),
    StatusOverride.deleteMany({}),
    StatusHistoryCorrection.deleteMany({}),
    StatusRunState.deleteMany({}),
    StatusSnapshot.deleteMany({}),
  ]);
  for (const slug of ['web-app', 'files']) {
    await StatusComponent.create({
      key: slug,
      publicSlug: slug,
      source: 'core',
      name: slug === 'web-app' ? 'Web app' : 'Files',
      group: 'platform',
      order: slug === 'web-app' ? 100 : 200,
      visibility: 'public',
      monitoring: 'manual',
      externallyMonitored: false,
      probeKeys: [],
    });
  }
});

const draftBody = (overrides: Record<string, unknown> = {}) => ({
  title: 'Investigating web app issues',
  body: 'We are looking into it.',
  components: [{ slug: 'web-app', impact: 'degraded' }],
  ...overrides,
});
const id = (reply: Reply) => reply.body.incident.publicId as string;
const idQuery = (publicId: string) => ({ id: publicId });

async function publishedIncident(user = DELEGATE, overrides: Record<string, unknown> = {}) {
  const created = await call(incidentsRoute, 'POST', user, { body: draftBody(overrides) });
  expect(created.status).toBe(201);
  const published = await call(publishDraftRoute, 'POST', FULL_ADMIN, {
    query: idQuery(id(created)),
    body: { version: created.body.incident.version },
  });
  expect(published.status).toBe(200);
  return { publicId: id(created), version: published.body.incident.version as number };
}

describe('the status page admin API', () => {
  describe('permission matrix', () => {
    const read = (route: unknown, query: Record<string, string> = {}) => ({ route, method: 'GET' as const, query });
    const readRoutes = [
      read(overviewRoute),
      read(componentsRoute),
      read(componentRoute, { slug: 'web-app' }),
      read(incidentsRoute),
      read(previewRoute),
      read(opsSignalsRoute),
    ];

    it('treats the org admin fixture as a real organization admin', async () => {
      expect(await Organization.exists({ userId: ORG_ADMIN.id, adminUserIds: ORG_ADMIN.id })).not.toBeNull();
    });

    it.each([
      ['a full admin', FULL_ADMIN, 200],
      ['a support:read delegate', SUPPORT, 200],
      ['a status:manage delegate', DELEGATE, 200],
      ['an org admin with no platform permission', ORG_ADMIN, 403],
    ])('reads for %s answer %i', async (_label, user, status) => {
      for (const { route, method, query } of readRoutes) {
        expect((await call(route, method, user, { query })).status).toBe(status);
      }
    });

    it.each([
      ['an anonymous request', undefined, false],
      ['an API key with the ADMIN scope', FULL_ADMIN, true],
    ])('answers 401 to %s on every route', async (_label, user, apiKey) => {
      const routes = [
        overviewRoute,
        componentsRoute,
        componentRoute,
        overrideRoute,
        correctionRoute,
        incidentsRoute,
        incidentRoute,
        publishDraftRoute,
        updatesRoute,
        resolveRoute,
        reopenRoute,
        notesRoute,
        postmortemRoute,
        retractRoute,
        probeRoute,
        previewRoute,
        publishRoute,
        opsSignalsRoute,
        databaseRoute,
      ];
      const reads = [overviewRoute, componentsRoute, previewRoute, opsSignalsRoute, databaseRoute];
      for (const route of routes) {
        const method = reads.includes(route) ? 'GET' : 'POST';
        expect((await call(route, method, user, { apiKey })).status).toBe(401);
      }
    });

    it('keeps writes from a support:read delegate and an org admin out', async () => {
      for (const user of [SUPPORT, ORG_ADMIN]) {
        expect((await call(incidentsRoute, 'POST', user, { body: draftBody() })).status).toBe(403);
        expect((await call(publishRoute, 'POST', user)).status).toBe(403);
        expect(
          (await call(notesRoute, 'POST', user, { query: idQuery('abcdefghij'), body: { body: 'x' } })).status
        ).toBe(403);
      }
      expect(await StatusIncident.countDocuments()).toBe(0);
    });

    it('keeps retraction and history correction for full admins', async () => {
      const { publicId, version } = await publishedIncident();
      const retract = { query: idQuery(publicId), body: { version, reason: 'Posted in error by mistake' } };
      expect((await call(retractRoute, 'POST', DELEGATE, retract)).body.message).toMatch(/Only full administrators/);
      const range = { from: '2026-03-10T10:00:00Z', to: '2026-03-10T11:00:00Z', reason: 'Probe outage was ours' };
      expect((await call(correctionRoute, 'POST', DELEGATE, { query: { slug: 'web-app' }, body: range })).status).toBe(
        403
      );
      expect(
        (await call(correctionRoute, 'POST', FULL_ADMIN, { query: { slug: 'web-app' }, body: range })).status
      ).toBe(201);
      expect((await call(retractRoute, 'POST', FULL_ADMIN, retract)).status).toBe(200);
    });
  });

  describe('a status:manage delegate runs an incident through the API alone', () => {
    it('creates, publishes, updates and resolves, with the stored snapshot current before each response', async () => {
      const created = await call(incidentsRoute, 'POST', DELEGATE, { body: draftBody() });
      expect(created.status).toBe(201);
      expect(created.body.incident).toMatchObject({
        published: false,
        version: 1,
        impact: 'minor',
        classification: 'standard',
      });
      expect((await storedSummary())?.activeIncidents ?? []).toEqual([]);

      const publicId = id(created);
      const published = await call(publishDraftRoute, 'POST', DELEGATE, {
        query: idQuery(publicId),
        body: { version: 1 },
      });
      expect(published.body).toMatchObject({ published: true, incident: { published: true, version: 2 } });
      expect((await storedSummary())?.activeIncidents.map(incident => incident.id)).toEqual([publicId]);

      const updated = await call(updatesRoute, 'POST', DELEGATE, {
        query: idQuery(publicId),
        body: {
          version: 2,
          status: 'identified',
          body: 'We found the cause.',
          impact: 'major',
          components: [{ slug: 'web-app', impact: 'partial_outage' }],
        },
      });
      expect(updated.body.published).toBe(true);
      const afterUpdate = await storedSummary();
      expect(afterUpdate?.activeIncidents[0]).toMatchObject({ status: 'identified', impact: 'major' });
      expect(afterUpdate?.components.find(row => row.slug === 'web-app')?.state).toBe('partial_outage');

      const resolved = await call(resolveRoute, 'POST', DELEGATE, {
        query: idQuery(publicId),
        body: { version: 3, body: 'All clear.' },
      });
      expect(resolved.body).toMatchObject({ published: true, incident: { status: 'resolved' } });
      expect((await storedSummary())?.activeIncidents).toEqual([]);
      expect(h.audit.map(entry => entry.action)).toEqual([
        'status.incident.created',
        'status.incident.published',
        'status.incident.updated',
        'status.incident.resolved',
      ]);
    });

    it('audits a post-update impact and component change with before and after values', async () => {
      const { publicId, version } = await publishedIncident();
      h.audit.length = 0;
      await call(updatesRoute, 'POST', DELEGATE, {
        query: idQuery(publicId),
        body: {
          version,
          status: 'identified',
          body: 'Widening the scope.',
          impact: 'critical',
          components: [
            { slug: 'web-app', impact: 'major_outage' },
            { slug: 'files', impact: 'degraded' },
          ],
        },
      });
      const entry = h.audit[0];
      expect(entry.action).toBe('status.incident.updated');
      expect(entry.target).toMatchObject({ kind: 'statusIncident', id: publicId });
      expect(entry.changes).toEqual(
        expect.arrayContaining([
          { field: 'impact', before: 'minor', after: 'critical' },
          {
            field: 'components',
            before: [{ slug: 'web-app', impact: 'degraded' }],
            after: [
              { slug: 'web-app', impact: 'major_outage' },
              { slug: 'files', impact: 'degraded' },
            ],
          },
        ])
      );
      const stored = await StatusIncident.findOne({ publicId }).lean();
      expect(stored?.updates.at(-1)).toMatchObject({
        impactChange: { from: 'minor', to: 'critical' },
        componentChanges: expect.arrayContaining([{ componentKey: 'files', from: null, to: 'degraded' }]),
      });
    });
  });

  describe('step-up', () => {
    it('refuses every public-output write without a recent step-up and changes nothing', async () => {
      const { publicId, version } = await publishedIncident();
      h.audit.length = 0;
      h.stepUp.done = false;
      const writes: [unknown, RequestMethod, Record<string, unknown>][] = [
        [updatesRoute, 'POST', { version, status: 'monitoring', body: 'Watching.' }],
        [updatesRoute, 'PATCH', { version, updateId: 'u_x', body: 'Fixed typo' }],
        [resolveRoute, 'POST', { version, body: 'Done.' }],
        [reopenRoute, 'POST', { version, body: 'Back.' }],
        [postmortemRoute, 'POST', { version, body: 'What happened.' }],
      ];
      for (const [route, method, body] of writes) {
        const reply = await call(route, method, DELEGATE, { query: idQuery(publicId), body });
        expect(reply).toMatchObject({ status: 403, body: { code: 'step_up_required' } });
      }
      const component = (route: unknown, method: RequestMethod, body: Record<string, unknown>) =>
        call(route, method, DELEGATE, { query: { slug: 'web-app' }, body });
      expect((await component(componentRoute, 'PATCH', { reason: 'Rename it', name: 'Web' })).status).toBe(403);
      expect(
        (
          await component(overrideRoute, 'POST', {
            kind: 'pin',
            state: 'degraded',
            durationMinutes: 30,
            reason: 'Hold it',
          })
        ).status
      ).toBe(403);
      expect((await component(overrideRoute, 'DELETE', { reason: 'Clear it now' })).status).toBe(403);
      expect((await StatusIncident.findOne({ publicId }).lean())?.version).toBe(version);
      expect(h.audit).toHaveLength(0);
    });

    it('asks for the 60-minute window on every step-up it requires', async () => {
      const { publicId, version } = await publishedIncident();
      h.stepUp.calls.length = 0;
      await call(updatesRoute, 'POST', DELEGATE, {
        query: idQuery(publicId),
        body: { version, status: 'monitoring', body: 'Watching.' },
      });
      await call(componentRoute, 'PATCH', DELEGATE, {
        query: { slug: 'web-app' },
        body: { reason: 'Rename it', name: 'Web' },
      });
      expect(h.stepUp.calls.length).toBeGreaterThanOrEqual(2);
      for (const options of h.stepUp.calls) expect(options).toEqual({ windowMs: STATUS_STEP_UP_WINDOW_MS });
      expect(STATUS_STEP_UP_WINDOW_MS).toBe(60 * 60 * 1000);
    });

    it('needs no step-up for drafts, notes and reads', async () => {
      h.stepUp.done = false;
      const created = await call(incidentsRoute, 'POST', DELEGATE, { body: draftBody() });
      expect(created.status).toBe(201);
      const publicId = id(created);
      expect(
        (
          await call(incidentRoute, 'PATCH', DELEGATE, {
            query: idQuery(publicId),
            body: { version: 1, title: 'Investigating files issues' },
          })
        ).status
      ).toBe(200);
      expect(
        (await call(notesRoute, 'POST', DELEGATE, { query: idQuery(publicId), body: { body: 'Paged at 12:00' } }))
          .status
      ).toBe(200);
      expect((await call(incidentRoute, 'GET', SUPPORT, { query: idQuery(publicId) })).status).toBe(200);
      expect(h.stepUp.calls).toHaveLength(0);
    });

    it('names a product draft component without a slug, so an edit can send the slugs back', async () => {
      const created = await call(incidentsRoute, 'POST', DELEGATE, { body: draftBody() });
      const publicId = id(created);
      await StatusProduct.create({
        key: 'acme',
        publicSlug: 'acme',
        name: 'Acme',
        order: 0,
        lifecycle: 'published',
        hosting: 'external',
        monitoring: 'contract',
        createdBy: 'a'.repeat(24),
      });
      await StatusIncident.updateOne(
        { publicId },
        { $push: { components: { componentKey: 'product:acme', impact: 'major_outage' } } }
      );

      const detail = await call(incidentRoute, 'GET', SUPPORT, { query: idQuery(publicId) });
      expect(detail.body.components).toEqual([
        expect.objectContaining({ componentKey: 'web-app', slug: 'web-app', name: null }),
        expect.objectContaining({ componentKey: 'product:acme', slug: null, name: 'Acme' }),
      ]);
      const slugs = (detail.body.components as { slug: string | null; impact: string }[]).flatMap(c =>
        c.slug ? [{ slug: c.slug, impact: c.impact }] : []
      );
      const edited = await call(incidentRoute, 'PATCH', DELEGATE, {
        query: idQuery(publicId),
        body: { version: 1, components: slugs },
      });
      expect(edited.status).toBe(200);
      const stored = await StatusIncident.findOne({ publicId }).lean();
      expect(stored?.components.map(c => c.componentKey)).toEqual(['web-app', 'product:acme']);
    });
  });

  describe('security-classified incidents', () => {
    it('lets a delegate raise a classification but not lower it, and records both', async () => {
      const created = await call(incidentsRoute, 'POST', DELEGATE, { body: draftBody({ classification: 'security' }) });
      const publicId = id(created);
      const lower = { query: idQuery(publicId), body: { version: 1, classification: 'standard' } };
      expect((await call(incidentRoute, 'PATCH', DELEGATE, lower)).status).toBe(403);
      expect((await call(incidentRoute, 'PATCH', FULL_ADMIN, lower)).body.incident.classification).toBe('standard');
      const raise = { query: idQuery(publicId), body: { version: 2, classification: 'security' } };
      expect((await call(incidentRoute, 'PATCH', DELEGATE, raise)).body.incident.classification).toBe('security');
      expect(h.audit.map(entry => entry.action)).toEqual([
        'status.incident.created',
        'status.incident.classification_lowered',
        'status.incident.classification_raised',
      ]);
      expect(h.audit[1]).toMatchObject({
        changes: [{ field: 'classification', before: 'security', after: 'standard' }],
      });
    });

    it('makes every public-output write Full, including an update carrying impact and components', async () => {
      const { publicId, version } = await publishedIncident(DELEGATE, { classification: 'security' });
      const body = {
        version,
        status: 'identified',
        body: 'Changes were made.',
        impact: 'major',
        components: [{ slug: 'web-app', impact: 'partial_outage' }],
      };
      const asDelegate = await call(updatesRoute, 'POST', DELEGATE, { query: idQuery(publicId), body });
      expect(asDelegate).toMatchObject({ status: 403 });
      expect(asDelegate.body.message).toMatch(/security-classified/);
      expect(
        (await call(resolveRoute, 'POST', DELEGATE, { query: idQuery(publicId), body: { version, body: 'Done.' } }))
          .status
      ).toBe(403);
      expect((await call(updatesRoute, 'POST', FULL_ADMIN, { query: idQuery(publicId), body })).status).toBe(200);
    });

    it('stores hashes, not text, in audit entries for a security-classified incident', async () => {
      const { publicId, version } = await publishedIncident(DELEGATE, { classification: 'security' });
      h.audit.length = 0;
      await call(updatesRoute, 'POST', FULL_ADMIN, {
        query: idQuery(publicId),
        body: { version, status: 'monitoring', body: 'Users should sign in again.' },
      });
      await call(notesRoute, 'POST', DELEGATE, {
        query: idQuery(publicId),
        body: { body: 'Vector was the upload path' },
      });
      const serialized = JSON.stringify(h.audit);
      expect(serialized).not.toContain('sign in again');
      expect(serialized).not.toContain('upload path');
      expect(h.audit[0].target.displayName).toBe(publicId);
      expect(h.audit[1]).toMatchObject({ action: 'status.incident.note_added', details: { note: { length: 26 } } });
    });

    it('lists a published security incident to a support:read reader, without its notes', async () => {
      const { publicId } = await publishedIncident(DELEGATE, { classification: 'security' });
      await call(notesRoute, 'POST', DELEGATE, { query: idQuery(publicId), body: { body: 'Private detail' } });
      const listed = await call(incidentsRoute, 'GET', SUPPORT);
      expect(listed.status).toBe(200);
      expect(listed.body.incidents).toHaveLength(1);
      expect(listed.body.incidents[0]).toMatchObject({ publicId, classification: 'security', internalNotes: [] });
      expect(listed.body.incidents[0].updates).toBeUndefined();
    });

    it('refuses a list cursor id sent without its timestamp', async () => {
      const lone = await call(incidentsRoute, 'GET', SUPPORT, { query: { beforeId: 'abcdefghij' } });
      expect(lone.status).toBe(400);
    });

    it('hides a security draft, its notes and detection evidence from a support:read reader', async () => {
      const created = await call(incidentsRoute, 'POST', DELEGATE, { body: draftBody({ classification: 'security' }) });
      const publicId = id(created);
      expect((await call(incidentRoute, 'GET', SUPPORT, { query: idQuery(publicId) })).status).toBe(404);
      expect((await call(incidentsRoute, 'GET', SUPPORT)).body.incidents).toEqual([]);
      expect((await call(incidentsRoute, 'GET', DELEGATE)).body.incidents).toHaveLength(1);

      await call(notesRoute, 'POST', DELEGATE, { query: idQuery(publicId), body: { body: 'Private detail' } });
      await StatusIncident.updateOne(
        { publicId },
        { $set: { detection: { firstFailureAt: new Date(), probeKeys: ['p1'] } } },
        { runValidators: true }
      );
      await call(publishDraftRoute, 'POST', FULL_ADMIN, { query: idQuery(publicId), body: { version: 1 } });
      const asSupport = await call(incidentRoute, 'GET', SUPPORT, { query: idQuery(publicId) });
      expect(asSupport.status).toBe(200);
      expect(asSupport.body.incident.internalNotes).toEqual([]);
      expect(asSupport.body.incident.detection).toBeUndefined();
      const asDelegate = await call(incidentRoute, 'GET', DELEGATE, { query: idQuery(publicId) });
      expect(asDelegate.body.incident.internalNotes).toHaveLength(1);
      expect(asDelegate.body.incident.detection).toBeDefined();
    });
  });

  describe('versions, text policy and strict audit', () => {
    it('answers a stale version with 409 and the current document', async () => {
      const created = await call(incidentsRoute, 'POST', DELEGATE, { body: draftBody() });
      const publicId = id(created);
      await call(incidentRoute, 'PATCH', DELEGATE, {
        query: idQuery(publicId),
        body: { version: 1, title: 'Investigating files issues' },
      });
      const stale = await call(incidentRoute, 'PATCH', DELEGATE, {
        query: idQuery(publicId),
        body: { version: 1, title: 'Another' },
      });
      expect(stale.status).toBe(409);
      expect(stale.body.current).toMatchObject({ title: 'Investigating files issues', version: 2 });
      const stalePublish = await call(publishDraftRoute, 'POST', DELEGATE, {
        query: idQuery(publicId),
        body: { version: 1 },
      });
      expect(stalePublish.status).toBe(409);
    });

    it('rejects unknown keys, a bad id and an unfilled placeholder', async () => {
      expect((await call(incidentsRoute, 'POST', DELEGATE, { body: draftBody({ published: true }) })).status).toBe(400);
      expect((await call(incidentRoute, 'GET', DELEGATE, { query: idQuery('not-an-id') })).status).toBe(404);
      const placeholder = await call(incidentsRoute, 'POST', DELEGATE, {
        body: draftBody({ body: 'Affecting {component} today.' }),
      });
      expect(placeholder).toMatchObject({ status: 400, body: { code: 'status_text_invalid' } });
      expect(
        (
          await call(incidentsRoute, 'POST', DELEGATE, {
            body: draftBody({ components: [{ slug: 'nope', impact: 'degraded' }] }),
          })
        ).status
      ).toBe(400);
      expect(await StatusIncident.countDocuments()).toBe(0);
    });

    it('needs warnings acknowledged and records the acknowledgement', async () => {
      const body = draftBody({ body: 'Contact ops@example.com for help.' });
      const refused = await call(incidentsRoute, 'POST', DELEGATE, { body });
      expect(refused).toMatchObject({ status: 400, body: { code: 'status_text_warnings' } });
      const code = refused.body.warnings[0].code as string;
      const accepted = await call(incidentsRoute, 'POST', DELEGATE, {
        body: { ...body, acknowledgedWarnings: [code] },
      });
      expect(accepted.status).toBe(201);
      expect(h.audit[0]).toMatchObject({ details: { acknowledgedWarnings: expect.arrayContaining([code]) } });
    });

    it('fails the action when a strict audit entry cannot be written, and notes are best effort', async () => {
      h.auditFailure = new Error('audit store down');
      await expect(call(incidentsRoute, 'POST', DELEGATE, { body: draftBody() })).rejects.toThrow('audit store down');
      expect(await StatusIncident.countDocuments()).toBe(0);
      expect(ADMIN_AUDIT_CATALOGUE['status.incident.created'].write).toBe('strict');
      expect(ADMIN_AUDIT_CATALOGUE['status.incident.note_added'].write).toBe('bestEffort');
    });

    it('limits an update correction to 15 minutes and keeps the old text admin-side', async () => {
      const { publicId, version } = await publishedIncident();
      const stored = await StatusIncident.findOne({ publicId }).lean();
      const updateId = stored!.updates[0].updateId;
      const fixed = await call(updatesRoute, 'PATCH', DELEGATE, {
        query: idQuery(publicId),
        body: { version, updateId, body: 'We are still looking into it.' },
      });
      expect(fixed.body.incident.updates[0]).toMatchObject({ body: 'We are still looking into it.' });
      expect(h.audit.at(-1)?.action).toBe('status.incident.corrected');
      await StatusIncident.updateOne({ publicId }, { $set: { 'updates.0.at': new Date(Date.now() - 16 * 60_000) } });
      const late = await call(updatesRoute, 'PATCH', DELEGATE, {
        query: idQuery(publicId),
        body: { version: version + 1, updateId, body: 'Too late' },
      });
      expect(late.status).toBe(400);
    });
  });

  describe('publishing', () => {
    it('reports published:false when the public store cannot be written, with the change stored', async () => {
      const failing: StatusPublisher = {
        name: 'failing',
        publish: async () => {
          throw new Error('bucket unavailable');
        },
      };
      h.publishers = [createMongoPublisher(), failing];
      const created = await call(incidentsRoute, 'POST', DELEGATE, { body: draftBody() });
      const published = await call(publishDraftRoute, 'POST', DELEGATE, {
        query: idQuery(id(created)),
        body: { version: 1 },
      });
      expect(published).toMatchObject({ status: 200, body: { published: false, error: 'failed' } });
      expect((await StatusIncident.findOne({ publicId: id(created) }).lean())?.published).toBe(true);
    });

    it('publishes now under the lease and audits it', async () => {
      const reply = await call(publishRoute, 'POST', DELEGATE);
      expect(reply.body).toEqual({ published: true });
      expect(h.audit[0]).toMatchObject({ action: 'status.snapshot.force_published', details: { published: true } });
      expect(await StatusSnapshot.findOne({ key: 'summary.json' })).not.toBeNull();
      expect((await StatusRunState.findById(STATUS_RUN_STATE_ID).lean())?.seq).toBe(1);
    });

    it('runs the checks manually and publishes a summary that says an admin ran them', async () => {
      const reply = await call(runChecksRoute, 'POST', DELEGATE);
      expect(reply).toMatchObject({ status: 200, body: { ran: true, published: true } });
      expect(h.audit.at(-1)).toMatchObject({ action: 'status.probes.manual_run', details: { ran: true } });
      const overview = await call(overviewRoute, 'GET', DELEGATE);
      expect(overview.body.run.trigger).toBe('manual');
      const doc = await StatusSnapshot.findOne({ key: 'summary.json' }).lean();
      const summary = JSON.parse(doc?.body ?? '{}') as { probesTrigger?: string; components?: unknown[] };
      expect(summary.probesTrigger).toBe('manual');
      expect(summary.components?.length).toBeGreaterThan(0);
    });

    it('declares a per-admin limit of six forced publishes a minute', () => {
      expect(h.rateLimits).toContainEqual({ limit: 6, windowMs: 60_000, bucket: 'admin-status-publish' });
    });

    it('reports published:false with error busy when another publish holds the lease', async () => {
      await ensureRunState();
      await StatusRunState.updateOne(
        { _id: STATUS_RUN_STATE_ID },
        { $set: { 'publishLease.owner': 'someone-else', 'publishLease.until': new Date('2100-01-01') } },
        { runValidators: true }
      );
      h.clockStepMs = 11_000;
      const created = await call(incidentsRoute, 'POST', DELEGATE, { body: draftBody() });
      const published = await call(publishDraftRoute, 'POST', DELEGATE, {
        query: idQuery(id(created)),
        body: { version: 1 },
      });
      expect(published).toMatchObject({ status: 200, body: { published: false, error: 'busy' } });
      expect((await StatusIncident.findOne({ publicId: id(created) }).lean())?.published).toBe(true);
      expect(await StatusSnapshot.countDocuments()).toBe(0);
    });

    it('previews the files a publish would write against the stored copy', async () => {
      await call(publishRoute, 'POST', DELEGATE);
      const first = await call(previewRoute, 'GET', SUPPORT);
      expect(first.body.files.find((file: { key: string }) => file.key === 'summary.json')).toMatchObject({
        change: 'unchanged',
      });
      h.publishers = [
        {
          name: 'failing',
          publish: async () => {
            throw new Error('bucket unavailable');
          },
        },
      ];
      const { publicId } = await publishedIncident();
      const second = await call(previewRoute, 'GET', SUPPORT);
      const keys = Object.fromEntries(
        second.body.files.map((file: { key: string; change: string }) => [file.key, file.change])
      );
      expect(keys[`incidents/${publicId}.json`]).toBe('new');
      expect(keys['summary.json']).toBe('changed');
    });
  });

  describe('retraction, reopen and postmortem', () => {
    it('retracts for a full admin and removes the incident from the next publish', async () => {
      const { publicId, version } = await publishedIncident();
      await call(publishRoute, 'POST', DELEGATE);
      expect((await storedSummary())?.activeIncidents).toHaveLength(1);
      const retracted = await call(retractRoute, 'POST', FULL_ADMIN, {
        query: idQuery(publicId),
        body: { version, reason: 'Posted in error by mistake' },
      });
      expect(retracted.body).toMatchObject({
        published: true,
        incident: { retracted: { reason: 'Posted in error by mistake' } },
      });
      expect((await storedSummary())?.activeIncidents).toEqual([]);
      expect(h.audit.at(-1)).toMatchObject({
        action: 'status.incident.retracted',
        reason: 'Posted in error by mistake',
      });
    });

    it('reopens a resolved incident and attaches a postmortem with an allowlisted link', async () => {
      const { publicId, version } = await publishedIncident();
      const resolved = await call(resolveRoute, 'POST', DELEGATE, {
        query: idQuery(publicId),
        body: { version, body: 'Fixed.' },
      });
      const reopened = await call(reopenRoute, 'POST', DELEGATE, {
        query: idQuery(publicId),
        body: { version: resolved.body.incident.version, body: 'It is back.' },
      });
      expect(reopened.body.incident).toMatchObject({ status: 'investigating' });
      expect(reopened.body.incident.resolvedAt).toBeUndefined();
      const again = await call(resolveRoute, 'POST', DELEGATE, {
        query: idQuery(publicId),
        body: { version: reopened.body.incident.version, body: 'Fixed again.' },
      });
      const offList = await call(postmortemRoute, 'POST', DELEGATE, {
        query: idQuery(publicId),
        body: { version: again.body.incident.version, url: 'https://elsewhere.example.net/pm' },
      });
      expect(offList.status).toBe(400);
      const attached = await call(postmortemRoute, 'POST', DELEGATE, {
        query: idQuery(publicId),
        body: { version: again.body.incident.version, url: 'https://app.example.com/pm', body: 'What happened.' },
      });
      expect(attached.body.incident.postmortem).toMatchObject({ url: 'https://app.example.com/pm' });
    });
  });

  describe('components', () => {
    it('edits display fields with a reason and audits before and after', async () => {
      const reply = await call(componentRoute, 'PATCH', DELEGATE, {
        query: { slug: 'web-app' },
        body: { reason: 'Clearer public name', name: 'Web application', description: 'The main site.' },
      });
      expect(reply.body).toMatchObject({ published: true, component: { name: 'Web application' } });
      expect(h.audit[0]).toMatchObject({
        action: 'status.component.edited',
        reason: 'Clearer public name',
        target: { kind: 'statusComponent', id: 'web-app' },
        changes: expect.arrayContaining([{ field: 'name', before: 'Web app', after: 'Web application' }]),
      });
    });

    it('audits a visibility change to public as a publication, and refuses a duplicate slug', async () => {
      await StatusComponent.updateOne({ key: 'files' }, { $set: { visibility: 'admin' } }, { runValidators: true });
      await call(componentRoute, 'PATCH', DELEGATE, {
        query: { slug: 'files' },
        body: { reason: 'Reviewed the name', visibility: 'public' },
      });
      expect(h.audit[0].action).toBe('status.component.published');
      const clash = await call(componentRoute, 'PATCH', DELEGATE, {
        query: { slug: 'files' },
        body: { reason: 'Rename the slug', publicSlug: 'web-app' },
      });
      expect(clash.status).toBe(409);
    });

    it('pins and suppresses within their limits, then clears', async () => {
      const slug = { slug: 'web-app' };
      const tooLong = await call(overrideRoute, 'POST', DELEGATE, {
        query: slug,
        body: { kind: 'suppress', durationMinutes: 25 * 60, reason: 'Known false alarm' },
      });
      expect(tooLong.status).toBe(400);
      const noState = await call(overrideRoute, 'POST', DELEGATE, {
        query: slug,
        body: { kind: 'pin', durationMinutes: 30, reason: 'Hold the state' },
      });
      expect(noState.status).toBe(400);
      const pinned = await call(overrideRoute, 'POST', DELEGATE, {
        query: slug,
        body: { kind: 'pin', state: 'degraded', durationMinutes: 30, reason: 'Hold the state' },
      });
      expect(pinned.status).toBe(201);
      expect((await storedSummary())?.components.find(row => row.slug === 'web-app')?.state).toBe('degraded');
      const cleared = await call(overrideRoute, 'DELETE', DELEGATE, {
        query: slug,
        body: { reason: 'Back to normal' },
      });
      expect(cleared.body).toMatchObject({ cleared: 1, published: true });
      expect((await storedSummary())?.components.find(row => row.slug === 'web-app')?.state).not.toBe('degraded');
      expect(
        (await call(overrideRoute, 'DELETE', DELEGATE, { query: slug, body: { reason: 'Nothing left' } })).status
      ).toBe(404);
      expect(h.audit.map(entry => entry.action)).toEqual(['status.component.pinned', 'status.component.unpinned']);
    });

    it('records a history correction for a full admin and marks the days dirty', async () => {
      const reply = await call(correctionRoute, 'POST', FULL_ADMIN, {
        query: { slug: 'web-app' },
        body: { from: '2026-03-10T10:00:00Z', to: '2026-03-10T11:00:00Z', reason: 'Probe outage was ours' },
      });
      expect(reply.status).toBe(201);
      expect(await StatusHistoryCorrection.countDocuments({ componentKey: 'web-app' })).toBe(1);
      expect((await StatusRunState.findById(STATUS_RUN_STATE_ID).lean())?.dirtyDays).toContain('2026-03-10');
      expect(h.audit[0].action).toBe('status.component.history_corrected');
      const tooWide = await call(correctionRoute, 'POST', FULL_ADMIN, {
        query: { slug: 'web-app' },
        body: { from: '2026-02-01T00:00:00Z', to: '2026-03-10T11:00:00Z', reason: 'Too much history' },
      });
      expect(tooWide.status).toBe(400);
    });
  });

  describe('atomic writes', () => {
    it('rolls back a history correction when its dirty-day write fails', async () => {
      await ensureRunState();
      const dirtyWrite = vi.spyOn(StatusRunState, 'updateOne').mockRejectedValueOnce(new Error('dirty-day store down'));
      try {
        await expect(
          call(correctionRoute, 'POST', FULL_ADMIN, {
            query: { slug: 'web-app' },
            body: { from: '2026-03-10T10:00:00Z', to: '2026-03-10T11:00:00Z', reason: 'Probe outage was ours' },
          })
        ).rejects.toThrow('dirty-day store down');
      } finally {
        dirtyWrite.mockRestore();
      }
      expect(await StatusHistoryCorrection.countDocuments()).toBe(0);
      expect(await StatusComponent.findOne({ key: 'web-app' }).lean()).toMatchObject({ version: 1 });
      expect(await StatusSnapshot.countDocuments()).toBe(0);
    });

    it('rolls back an incident retraction when its dirty-day write fails', async () => {
      const incident = await publishedIncident();
      const snapshotCount = await StatusSnapshot.countDocuments();
      const dirtyWrite = vi.spyOn(StatusRunState, 'updateOne').mockRejectedValueOnce(new Error('dirty-day store down'));
      try {
        await expect(
          call(retractRoute, 'POST', FULL_ADMIN, {
            query: idQuery(incident.publicId),
            body: { version: incident.version, reason: 'Incorrect incident report' },
          })
        ).rejects.toThrow('dirty-day store down');
      } finally {
        dirtyWrite.mockRestore();
      }
      const stored = await StatusIncident.findOne({ publicId: incident.publicId }).lean();
      expect(stored).toMatchObject({ version: incident.version });
      expect(stored?.retracted).toBeUndefined();
      expect(await StatusSnapshot.countDocuments()).toBe(snapshotCount);
    });

    it('stores nothing and publishes nothing when the audit entry of a publish fails', async () => {
      const created = await call(incidentsRoute, 'POST', DELEGATE, { body: draftBody() });
      const publicId = id(created);
      h.auditFailure = new Error('audit store down');
      await expect(
        call(publishDraftRoute, 'POST', DELEGATE, { query: idQuery(publicId), body: { version: 1 } })
      ).rejects.toThrow('audit store down');
      expect(await StatusIncident.findOne({ publicId }).lean()).toMatchObject({ published: false, version: 1 });
      expect(await StatusRunState.findById(STATUS_RUN_STATE_ID).lean()).toBeNull();
      expect(await StatusSnapshot.countDocuments()).toBe(0);
    });

    it('stores nothing and publishes nothing when the audit entry of a component write fails', async () => {
      h.auditFailure = new Error('audit store down');
      await expect(
        call(componentRoute, 'PATCH', DELEGATE, {
          query: { slug: 'web-app' },
          body: { reason: 'Clearer public name', name: 'Web application' },
        })
      ).rejects.toThrow('audit store down');
      await expect(
        call(overrideRoute, 'POST', DELEGATE, {
          query: { slug: 'web-app' },
          body: { kind: 'pin', state: 'degraded', durationMinutes: 30, reason: 'Hold the state' },
        })
      ).rejects.toThrow('audit store down');
      expect(await StatusComponent.findOne({ key: 'web-app' }).lean()).toMatchObject({ name: 'Web app', version: 1 });
      expect(await StatusOverride.countDocuments()).toBe(0);
      expect(await StatusSnapshot.countDocuments()).toBe(0);
    });

    it('applies a title and a classification together or not at all', async () => {
      const created = await call(incidentsRoute, 'POST', DELEGATE, { body: draftBody() });
      const publicId = id(created);
      const patch = { version: 1, title: 'Investigating files issues', classification: 'security' };

      h.auditFailure = new Error('audit store down');
      await expect(call(incidentRoute, 'PATCH', DELEGATE, { query: idQuery(publicId), body: patch })).rejects.toThrow(
        'audit store down'
      );
      expect(await StatusIncident.findOne({ publicId }).lean()).toMatchObject({
        title: 'Investigating web app issues',
        classification: 'standard',
        version: 1,
      });

      h.auditFailure = null;
      const placeholder = await call(incidentRoute, 'PATCH', DELEGATE, {
        query: idQuery(publicId),
        body: { ...patch, title: 'Affecting {component} today' },
      });
      expect(placeholder.status).toBe(400);
      expect(await StatusIncident.findOne({ publicId }).lean()).toMatchObject({
        classification: 'standard',
        version: 1,
      });

      h.audit.length = 0;
      const applied = await call(incidentRoute, 'PATCH', DELEGATE, { query: idQuery(publicId), body: patch });
      expect(applied.body.incident).toMatchObject({
        title: 'Investigating files issues',
        classification: 'security',
        version: 2,
      });
      expect(h.audit.map(entry => entry.action)).toEqual([
        'status.incident.updated',
        'status.incident.classification_raised',
      ]);
    });

    it('answers a stale caller with 409 before it is authorized', async () => {
      const { publicId, version } = await publishedIncident(DELEGATE, { classification: 'security' });
      const body = { version: version - 1, status: 'monitoring', body: 'Watching.' };
      const stale = await call(updatesRoute, 'POST', DELEGATE, { query: idQuery(publicId), body });
      expect(stale.status).toBe(409);
      expect(stale.body.current).toMatchObject({ publicId, version });
      expect(stale.body.current).not.toHaveProperty('_id');
    });
  });

  describe('step-up on the remaining writes', () => {
    it('refuses publish, retract, history correction and a classification change, changing nothing', async () => {
      const draft = await call(incidentsRoute, 'POST', DELEGATE, { body: draftBody() });
      const live = await publishedIncident();
      h.audit.length = 0;
      h.stepUp.done = false;
      const refused = { status: 403, body: { code: 'step_up_required' } };

      expect(
        await call(publishDraftRoute, 'POST', DELEGATE, { query: idQuery(id(draft)), body: { version: 1 } })
      ).toMatchObject(refused);
      expect(
        await call(retractRoute, 'POST', FULL_ADMIN, {
          query: idQuery(live.publicId),
          body: { version: live.version, reason: 'Posted in error by mistake' },
        })
      ).toMatchObject(refused);
      expect(
        await call(correctionRoute, 'POST', FULL_ADMIN, {
          query: { slug: 'web-app' },
          body: { from: '2026-03-10T10:00:00Z', to: '2026-03-10T11:00:00Z', reason: 'Probe outage was ours' },
        })
      ).toMatchObject(refused);
      expect(
        await call(incidentRoute, 'PATCH', DELEGATE, {
          query: idQuery(live.publicId),
          body: { version: live.version, classification: 'security' },
        })
      ).toMatchObject(refused);

      expect(await StatusIncident.findOne({ publicId: id(draft) }).lean()).toMatchObject({
        published: false,
        version: 1,
      });
      expect(await StatusIncident.findOne({ publicId: live.publicId }).lean()).toMatchObject({
        classification: 'standard',
        version: live.version,
      });
      expect(await StatusHistoryCorrection.countDocuments()).toBe(0);
      expect(h.audit).toHaveLength(0);
    });

    it('lets a classification raise on a published incident through once the step-up is fresh', async () => {
      const live = await publishedIncident();
      h.stepUp.calls.length = 0;
      const raised = await call(incidentRoute, 'PATCH', DELEGATE, {
        query: idQuery(live.publicId),
        body: { version: live.version, classification: 'security' },
      });
      expect(raised.body.incident).toMatchObject({ classification: 'security', published: true });
      expect(h.stepUp.calls).toEqual([{ windowMs: STATUS_STEP_UP_WINDOW_MS }]);
    });
  });

  describe('component versions', () => {
    const slug = { slug: 'web-app' };
    const pin = (version: number, state: string) =>
      call(overrideRoute, 'POST', DELEGATE, {
        query: slug,
        body: { version, kind: 'pin', state, durationMinutes: 30, reason: 'Hold the state' },
      });

    it('requires a version on every component write', async () => {
      const noVersion = { version: undefined };
      expect(
        (
          await call(componentRoute, 'PATCH', DELEGATE, {
            query: slug,
            body: { ...noVersion, reason: 'Rename it', name: 'Web' },
          })
        ).status
      ).toBe(400);
      expect(
        (await call(overrideRoute, 'DELETE', DELEGATE, { query: slug, body: { ...noVersion, reason: 'Clear it now' } }))
          .status
      ).toBe(400);
      expect(
        (
          await call(correctionRoute, 'POST', FULL_ADMIN, {
            query: slug,
            body: {
              ...noVersion,
              from: '2026-03-10T10:00:00Z',
              to: '2026-03-10T11:00:00Z',
              reason: 'Probe outage was ours',
            },
          })
        ).status
      ).toBe(400);
    });

    it('bumps the version on each write and answers a stale one with 409 and the current view', async () => {
      const edited = await call(componentRoute, 'PATCH', DELEGATE, {
        query: slug,
        body: { version: 1, reason: 'Clearer public name', name: 'Web application' },
      });
      expect(edited.body.component.version).toBe(2);
      const stalePatch = await call(componentRoute, 'PATCH', DELEGATE, {
        query: slug,
        body: { version: 1, reason: 'Clearer public name', name: 'Web portal' },
      });
      expect(stalePatch.status).toBe(409);
      expect(stalePatch.body.current).toMatchObject({ name: 'Web application', version: 2 });
      expect((await pin(1, 'degraded')).status).toBe(409);
      const staleClear = await call(overrideRoute, 'DELETE', DELEGATE, {
        query: slug,
        body: { version: 1, reason: 'Clear it now' },
      });
      expect(staleClear.status).toBe(409);
      expect((await pin(2, 'degraded')).status).toBe(201);
      expect(await StatusComponent.findOne({ key: 'web-app' }).lean()).toMatchObject({ version: 3 });
    });

    it('leaves exactly one pin active when two pins race', async () => {
      const replies = await Promise.all([pin(1, 'degraded'), pin(1, 'partial_outage')]);
      expect(replies.map(reply => reply.status).sort()).toEqual([201, 409]);
      expect(
        await StatusOverride.countDocuments({ componentKey: 'web-app', kind: 'pin', clearedAt: { $exists: false } })
      ).toBe(1);
      expect(h.audit.filter(entry => entry.action === 'status.component.pinned')).toHaveLength(1);
    });

    it('treats a document stored without a version as version 1', async () => {
      await StatusComponent.collection.updateOne({ key: 'files' }, { $unset: { version: '' } });
      const edited = await call(componentRoute, 'PATCH', DELEGATE, {
        query: { slug: 'files' },
        body: { version: 1, reason: 'Clearer public name', name: 'File storage' },
      });
      expect(edited.body.component).toMatchObject({ name: 'File storage', version: 2 });
    });

    it('does nothing for an edit that changes no field', async () => {
      const reply = await call(componentRoute, 'PATCH', DELEGATE, {
        query: slug,
        body: { version: 1, reason: 'Same name again', name: 'Web app' },
      });
      expect(reply.status).toBe(200);
      expect(reply.body.component).toMatchObject({ name: 'Web app', version: 1 });
      expect(reply.body.published).toBeUndefined();
      expect(h.audit).toHaveLength(0);
      expect(h.stepUp.calls).toHaveLength(0);
      expect(await StatusSnapshot.countDocuments()).toBe(0);
    });
  });

  describe('incident paging', () => {
    it('does not skip incidents that share a start time across a page boundary', async () => {
      for (const title of ['One issue', 'Two issue', 'Three issue']) {
        await call(incidentsRoute, 'POST', DELEGATE, { body: draftBody({ title }) });
      }
      await StatusIncident.updateMany({}, { $set: { startedAt: new Date('2026-03-10T10:00:00Z') } });
      const seen: string[] = [];
      let cursor: Record<string, string> = {};
      for (let page = 0; page < 3; page += 1) {
        const reply = await call(incidentsRoute, 'GET', DELEGATE, { query: { limit: '2', ...cursor } });
        seen.push(...reply.body.incidents.map((row: { publicId: string }) => row.publicId));
        if (!reply.body.nextBefore) break;
        cursor = { before: reply.body.nextBefore, beforeId: reply.body.nextBeforeId };
      }
      expect(new Set(seen).size).toBe(3);
      expect(seen).toHaveLength(3);
    });
  });

  describe('reads', () => {
    it('summarises the overview and lists components with their overrides', async () => {
      await call(incidentsRoute, 'POST', DELEGATE, { body: draftBody() });
      const overview = await call(overviewRoute, 'GET', SUPPORT);
      expect(overview.body).toMatchObject({
        incidents: { active: 0, drafts: 1, autoDrafts: 0, scheduledMaintenance: 0 },
        components: { total: 2, byVisibility: { public: 2 } },
      });
      const list = await call(componentsRoute, 'GET', SUPPORT);
      expect(list.body.components.map((row: { publicSlug: string }) => row.publicSlug)).toEqual(['web-app', 'files']);
      expect((await call(probeRoute, 'GET', SUPPORT, { query: { probeKey: 'nope.check' } })).status).toBe(404);
    });

    it('reports ops signals to a support reader, with a failed source confined to its section', async () => {
      const now = Date.now();
      await Promise.all([StatusCronHeartbeat.deleteMany({}), StatusExternalTransition.deleteMany({})]);
      await StatusCronHeartbeat.create({
        _id: 'generationJobSweep',
        lastStartedAt: new Date(now - 60_000),
        lastSucceededAt: new Date(now - 55_000),
      });
      await StatusCronHeartbeat.create({
        _id: 'creditHoldSweep',
        lastSucceededAt: new Date(now - 3_600_000),
        lastFailedAt: new Date(now - 60_000),
        lastErrorClass: 'MongoServerError',
      });
      await StatusExternalTransition.create([
        { at: new Date(now - 7_200_000), state: 'down', sourceKey: 'a', expiresAt: new Date(now + 86_400_000) },
        { at: new Date(now - 3_600_000), state: 'up', sourceKey: 'b', expiresAt: new Date(now + 86_400_000) },
        { at: new Date(now - 40 * 86_400_000), state: 'down', sourceKey: 'c', expiresAt: new Date(now + 86_400_000) },
      ]);

      const reply = await call(opsSignalsRoute, 'GET', SUPPORT);
      expect(reply.status).toBe(200);
      expect(reply.body.queues.items).toEqual([expect.objectContaining({ label: 'image-generation', deadLetters: 3 })]);
      expect(reply.body.alarms).toMatchObject({ total: 4, items: [{ name: 'dlq-x-messages' }] });
      expect(reply.body.ecs).toEqual({ items: [], error: 'ECS services could not be read' });
      const crons = Object.fromEntries(
        reply.body.crons.items.map((row: { name: string; status: string }) => [row.name, row.status])
      );
      expect(crons).toMatchObject({
        generationJobSweep: 'fresh',
        creditHoldSweep: 'failing',
        questTimeoutSweep: 'never_ran',
      });
      expect(reply.body.external.items.map((row: { state: string }) => row.state)).toEqual(['up', 'down']);
      expect(h.rateLimits).toContainEqual({ limit: 12, windowMs: 60_000, bucket: 'admin-status-ops-signals' });
    });

    it('opens the database view only to a status reader who also holds settings:manage', async () => {
      const settingsOnly = { id: 'f'.repeat(24), isAdmin: false, adminPermissions: ['settings:manage'], sid: 's5' };
      const settingsAndStatus = { ...settingsOnly, adminPermissions: ['settings:manage', 'status:manage'] };
      for (const user of [DELEGATE, SUPPORT, settingsOnly, ORG_ADMIN]) {
        expect((await call(databaseRoute, 'GET', user)).status).toBe(403);
      }
      expect((await call(databaseRoute, 'GET', settingsAndStatus)).status).toBe(200);

      const reply = await call(databaseRoute, 'GET', FULL_ADMIN);
      expect(reply.status).toBe(200);
      expect(reply.body).toMatchObject({
        connected: true,
        hosting: 'self_managed',
        topology: { value: { kind: 'replica_set' } },
        size: { value: { name: mongoose.connection.db!.databaseName } },
        driver: { name: expect.stringContaining('nodejs') },
      });
      expect(reply.body.ping.value.samplesMs).toHaveLength(3);
      expect(reply.body.size.value.collections).toBeGreaterThan(0);
      expect(reply.body.topology.value.members.some((m: { role: string }) => m.role === 'primary')).toBe(true);
      expect(reply.body.checks.map((check: { key: string }) => check.key)).toEqual(
        expect.arrayContaining(['connection', 'tls', 'transactions', 'serverVersion'])
      );
      expect(JSON.stringify(reply.body)).not.toContain(database.getUri());
      expect(h.rateLimits).toContainEqual({ limit: 12, windowMs: 60_000, bucket: 'admin-status-database' });
    });

    it('lists incidents by state', async () => {
      const { publicId } = await publishedIncident();
      await call(incidentsRoute, 'POST', DELEGATE, { body: draftBody({ title: 'Draft one' }) });
      const byState = async (state: string) =>
        (await call(incidentsRoute, 'GET', SUPPORT, { query: { state } })).body.incidents.map(
          (row: { publicId: string }) => row.publicId
        );
      expect(await byState('active')).toEqual([publicId]);
      expect(await byState('draft')).toHaveLength(1);
      expect(await byState('all')).toHaveLength(2);
    });
  });

  it('refuses a non-admin the same way every other admin route does', async () => {
    const reply = await call(overviewRoute, 'GET', ORG_ADMIN);
    expect(reply.body.message).toMatch(/Missing permission/);
  });

  it('mounts CSRF protection on each of the 18 routes that write', () => {
    expect(h.csrfWired).toBe(18);
  });

  describe('probe detail', () => {
    it('returns the probe state and its newest 50 results without storage ids', async () => {
      const base = Date.now() - 3_600_000;
      await StatusProbeState.create({
        probeKey: 'web.check',
        componentKey: 'web-app',
        state: 'operational',
        lastResultAt: new Date(base),
        lastRunScheduledAt: new Date(base),
        lastChangeAt: new Date(base),
      });
      await StatusProbeResult.insertMany(
        Array.from({ length: 51 }, (_, index) => ({
          probeKey: 'web.check',
          componentKey: 'web-app',
          tier: 'synthetic',
          at: new Date(base + index * 60_000),
          scheduledAt: new Date(base + index * 60_000),
          outcome: 'pass',
          expiresAt: new Date(Date.now() + 86_400_000),
        }))
      );
      const reply = await call(probeRoute, 'GET', SUPPORT, { query: { probeKey: 'web.check' } });
      expect(reply.status).toBe(200);
      expect(reply.body.state).toMatchObject({ probeKey: 'web.check', state: 'operational' });
      expect(reply.body.state).not.toHaveProperty('_id');
      expect(reply.body.results).toHaveLength(50);
      expect(reply.body.results[0]).not.toHaveProperty('_id');
      const times = reply.body.results.map((row: { at: string }) => new Date(row.at).getTime());
      expect(times).toEqual([...times].sort((a, b) => b - a));
      expect(times[0]).toBe(base + 50 * 60_000);
    });
  });

  describe('overrides and component refusals', () => {
    it('suppresses for a bounded time, keeps the automatic state public and audits it', async () => {
      const suppressed = await call(overrideRoute, 'POST', DELEGATE, {
        query: { slug: 'web-app' },
        body: { kind: 'suppress', durationMinutes: 60, reason: 'Known false alarm' },
      });
      expect(suppressed.status).toBe(201);
      expect(suppressed.body).toMatchObject({ published: true, override: { kind: 'suppress' } });
      expect(h.audit.at(-1)).toMatchObject({ action: 'status.component.suppressed', reason: 'Known false alarm' });
      expect((await storedSummary())?.components.find(row => row.slug === 'web-app')?.state).toBe('operational');
      const cleared = await call(overrideRoute, 'DELETE', DELEGATE, {
        query: { slug: 'web-app' },
        body: { reason: 'Alarm resolved' },
      });
      expect(cleared.body).toMatchObject({ cleared: 1 });
      expect(h.audit.at(-1)?.action).toBe('status.component.unpinned');
    });

    it('refuses to edit or override a retired component and a correction ending in the future', async () => {
      await StatusComponent.updateOne({ key: 'files' }, { $set: { retiredAt: new Date() } }, { runValidators: true });
      const slug = { slug: 'files' };
      const edit = await call(componentRoute, 'PATCH', DELEGATE, {
        query: slug,
        body: { reason: 'Rename', name: 'X' },
      });
      expect(edit).toMatchObject({ status: 400, body: { message: expect.stringMatching(/retired/) } });
      const pin = await call(overrideRoute, 'POST', DELEGATE, {
        query: slug,
        body: { kind: 'pin', state: 'degraded', durationMinutes: 30, reason: 'Hold the state' },
      });
      expect(pin.status).toBe(400);
      const future = await call(correctionRoute, 'POST', FULL_ADMIN, {
        query: { slug: 'web-app' },
        body: {
          from: new Date(Date.now() + 3_600_000).toISOString(),
          to: new Date(Date.now() + 7_200_000).toISOString(),
          reason: 'Probe outage was ours',
        },
      });
      expect(future.status).toBe(400);
      expect(await StatusHistoryCorrection.countDocuments()).toBe(0);
      expect(h.audit).toEqual([]);
    });
  });

  describe('incident refusals and redaction', () => {
    it('refuses a patch that changes nothing', async () => {
      const created = await call(incidentsRoute, 'POST', DELEGATE, { body: draftBody() });
      const same = await call(incidentRoute, 'PATCH', DELEGATE, {
        query: idQuery(id(created)),
        body: { version: 1, classification: 'standard' },
      });
      expect(same).toMatchObject({ status: 400, body: { message: 'Nothing to change' } });
    });

    it('counts a security draft in the overview only for a reader who may see it', async () => {
      await call(incidentsRoute, 'POST', DELEGATE, { body: draftBody({ classification: 'security' }) });
      expect((await call(overviewRoute, 'GET', SUPPORT)).body.incidents).toMatchObject({ drafts: 0, autoDrafts: 0 });
      expect((await call(overviewRoute, 'GET', DELEGATE)).body.incidents).toMatchObject({ drafts: 1 });
    });

    it('keeps the text an update was corrected away from out of a support:read view', async () => {
      const { publicId, version } = await publishedIncident(DELEGATE, { classification: 'security' });
      const stored = await StatusIncident.findOne({ publicId }).lean();
      const fixed = await call(updatesRoute, 'PATCH', FULL_ADMIN, {
        query: idQuery(publicId),
        body: { version, updateId: stored!.updates[0].updateId, body: 'Corrected wording.' },
      });
      expect(fixed.status).toBe(200);
      const asSupport = await call(incidentRoute, 'GET', SUPPORT, { query: idQuery(publicId) });
      expect(asSupport.body.incident.updates[0].body).toBe('Corrected wording.');
      expect(JSON.stringify(asSupport.body)).not.toContain('We are looking into it');
      const asDelegate = await call(incidentRoute, 'GET', DELEGATE, { query: idQuery(publicId) });
      expect(JSON.stringify(asDelegate.body)).toContain('We are looking into it');
    });
  });

  describe('maintenance through the API', () => {
    const maintenance = (overrides: Record<string, unknown> = {}) => ({
      kind: 'maintenance',
      title: 'Planned database maintenance',
      body: 'We will upgrade the database.',
      components: [{ slug: 'web-app', impact: 'degraded' }],
      scheduledStartAt: new Date(Date.now() + 86_400_000).toISOString(),
      scheduledEndAt: new Date(Date.now() + 90_000_000).toISOString(),
      plannedMessages: { start: 'Maintenance has started.', end: 'Maintenance is complete.' },
      ...overrides,
    });

    it('creates, edits one planned message without dropping the other, and publishes as scheduled', async () => {
      const created = await call(incidentsRoute, 'POST', DELEGATE, { body: maintenance() });
      expect(created).toMatchObject({ status: 201, body: { incident: { kind: 'maintenance', status: 'scheduled' } } });
      const publicId = id(created);
      const edited = await call(incidentRoute, 'PATCH', DELEGATE, {
        query: idQuery(publicId),
        body: { version: 1, plannedMessages: { start: 'The upgrade is under way.' } },
      });
      expect(edited.body.incident.plannedMessages).toEqual({
        start: 'The upgrade is under way.',
        end: 'Maintenance is complete.',
      });
      const published = await call(publishDraftRoute, 'POST', FULL_ADMIN, {
        query: idQuery(publicId),
        body: { version: 2 },
      });
      expect(published.status).toBe(200);
      const overview = await call(overviewRoute, 'GET', SUPPORT);
      expect(overview.body.incidents).toMatchObject({ drafts: 0, scheduledMaintenance: 1 });
    });

    it('applies the text policy to planned messages and refuses a schedule on an incident', async () => {
      const bad = await call(incidentsRoute, 'POST', DELEGATE, {
        body: maintenance({ plannedMessages: { start: 'Affecting {component} today.' } }),
      });
      expect(bad).toMatchObject({ status: 400, body: { code: 'status_text_invalid' } });
      const plain = await call(incidentsRoute, 'POST', DELEGATE, {
        body: draftBody({ plannedMessages: { start: 'Not a maintenance.' } }),
      });
      expect(plain.status).toBe(400);
      const created = await call(incidentsRoute, 'POST', DELEGATE, { body: maintenance() });
      const patched = await call(incidentRoute, 'PATCH', DELEGATE, {
        query: idQuery(id(created)),
        body: { version: 1, plannedMessages: { end: 'Affecting {component} today.' } },
      });
      expect(patched).toMatchObject({ status: 400, body: { code: 'status_text_invalid' } });
    });
  });

  describe('product registry', () => {
    const keyQuery = { key: 'acme-docs' };
    const productBody = (overrides: Record<string, unknown> = {}) => ({
      key: 'acme-docs',
      publicSlug: 'acme-docs',
      name: 'Acme docs',
      hosting: 'external',
      monitoring: 'contract',
      dependsOn: ['web-app'],
      sites: [{ key: 'main', publicSlug: 'main', name: 'Docs site', url: 'https://docs.example.com', order: 0 }],
      contactEmail: 'owner@example.com',
      internalNotes: 'Run by the docs team',
      ...overrides,
    });
    const egressBody = (version: number) => ({
      version,
      reason: 'Reviewed the docs probe target',
      checkUrl: 'https://docs.example.com/health',
      allowedHosts: ['docs.example.com'],
    });

    it('lets a status:manage delegate create a pending product and a full admin complete its egress, with audit rows', async () => {
      const created = await call(productsRoute, 'POST', DELEGATE, { body: productBody() });
      expect(created.status).toBe(201);
      expect(created.body.product).toMatchObject({ lifecycle: 'pending', version: 1, dependsOn: ['web-app'] });
      expect(created.body.product.egress).toBeUndefined();

      expect((await call(productEgressRoute, 'POST', DELEGATE, { query: keyQuery, body: egressBody(1) })).status).toBe(
        403
      );
      const blocked = await call(productPublishRoute, 'POST', DELEGATE, { query: keyQuery, body: { version: 1 } });
      expect(blocked).toMatchObject({ status: 400, body: { code: 'status_product_egress_required' } });

      const set = await call(productEgressRoute, 'POST', FULL_ADMIN, { query: keyQuery, body: egressBody(1) });
      expect(set.status).toBe(200);
      expect(set.body.product).toMatchObject({
        version: 2,
        egress: { checkUrl: 'https://docs.example.com/health', allowedHosts: ['docs.example.com'] },
      });
      const published = await call(productPublishRoute, 'POST', DELEGATE, { query: keyQuery, body: { version: 2 } });
      expect(published.status).toBe(200);
      expect(published.body.product).toMatchObject({ lifecycle: 'published', version: 3 });

      expect(h.audit.map(entry => entry.action)).toEqual([
        'status.product.created',
        'status.product.egress_set',
        'status.product.published',
      ]);
      expect(h.audit[1]).toMatchObject({
        target: { kind: 'statusProduct', id: 'acme-docs' },
        reason: 'Reviewed the docs probe target',
        changes: [{ field: 'egress', before: null }],
      });
      for (const action of ['status.product.created', 'status.product.egress_set'] as const) {
        expect(ADMIN_AUDIT_CATALOGUE[action].write).toBe('strict');
      }
    });

    it('refuses egress in a create or edit body and hides it from a support reader', async () => {
      const smuggled = await call(productsRoute, 'POST', DELEGATE, {
        body: productBody({ egress: { checkUrl: 'https://evil.example.net', allowedHosts: ['evil.example.net'] } }),
      });
      expect(smuggled.status).toBe(400);
      expect(JSON.stringify(smuggled.body)).toContain('egress');
      await call(productsRoute, 'POST', DELEGATE, { body: productBody() });
      const patched = await call(productRoute, 'PATCH', DELEGATE, {
        query: keyQuery,
        body: { version: 1, reason: 'Change the probe target', egress: { checkUrl: 'https://evil.example.net' } },
      });
      expect(patched.status).toBe(400);
      expect(JSON.stringify(patched.body)).toContain('egress');
      await call(productEgressRoute, 'POST', FULL_ADMIN, { query: keyQuery, body: egressBody(1) });

      const asSupport = await call(productRoute, 'GET', SUPPORT, { query: keyQuery });
      expect(asSupport.status).toBe(200);
      expect(asSupport.body.product.egress).toBeUndefined();
      const listed = await call(productsRoute, 'GET', SUPPORT);
      expect(listed.body.products[0].egress).toBeUndefined();
      const asDelegate = await call(productRoute, 'GET', DELEGATE, { query: keyQuery });
      expect(asDelegate.body.product.egress).toMatchObject({ checkUrl: 'https://docs.example.com/health' });
    });

    it('refuses an egress whose allowed hosts leave out the check address host', async () => {
      await call(productsRoute, 'POST', DELEGATE, { body: productBody() });
      const reply = await call(productEgressRoute, 'POST', FULL_ADMIN, {
        query: keyQuery,
        body: { ...egressBody(1), allowedHosts: ['other.example.com'] },
      });
      expect(reply.status).toBe(400);
      expect(JSON.stringify(reply.body)).toContain('allowed hosts must include');
    });

    it('edits with a reason, answers 409 to a stale version and a duplicate slug, and refuses an unknown component', async () => {
      await call(productsRoute, 'POST', DELEGATE, { body: productBody() });
      await call(productsRoute, 'POST', DELEGATE, { body: productBody({ key: 'acme-blog', publicSlug: 'acme-blog' }) });
      const edited = await call(productRoute, 'PATCH', DELEGATE, {
        query: keyQuery,
        body: { version: 1, reason: 'Clearer public name', name: 'Acme documentation' },
      });
      expect(edited.body.product).toMatchObject({ name: 'Acme documentation', version: 2 });
      expect(h.audit.at(-1)).toMatchObject({
        action: 'status.product.edited',
        changes: [{ field: 'name', before: 'Acme docs', after: 'Acme documentation' }],
      });
      const stale = await call(productRoute, 'PATCH', DELEGATE, {
        query: keyQuery,
        body: { version: 1, reason: 'Clearer public name', name: 'Acme docs again' },
      });
      expect(stale.status).toBe(409);
      const clash = await call(productRoute, 'PATCH', DELEGATE, {
        query: keyQuery,
        body: { version: 2, reason: 'Rename the public slug', publicSlug: 'acme-blog' },
      });
      expect(clash.status).toBe(409);
      const unknown = await call(productsRoute, 'POST', DELEGATE, {
        body: productBody({ key: 'acme-api', publicSlug: 'acme-api', dependsOn: ['no-such-thing'] }),
      });
      expect(unknown).toMatchObject({ status: 400, body: { message: 'Unknown component: no-such-thing' } });
      expect(await StatusProduct.countDocuments()).toBe(2);
    });

    it('retires a product and refuses later changes', async () => {
      await call(productsRoute, 'POST', DELEGATE, { body: productBody() });
      const retired = await call(productRoute, 'DELETE', DELEGATE, {
        query: keyQuery,
        body: { version: 1, reason: 'The product was shut down' },
      });
      expect(retired.status).toBe(200);
      expect(retired.body.product.retiredAt).toBeDefined();
      const after = await call(productRoute, 'PATCH', DELEGATE, {
        query: keyQuery,
        body: { version: 2, reason: 'Clearer public name', name: 'Acme' },
      });
      expect(after).toMatchObject({ status: 400, body: { message: 'A retired product cannot be changed' } });
      expect(h.audit.map(entry => entry.action)).toEqual(['status.product.created', 'status.product.retired']);
    });

    it('refuses retirement while a status domain is listed or a removed one still redirects', async () => {
      const redirecting = async () =>
        new Response(null, {
          status: 302,
          headers: {
            location: 'https://status.example.com/products/acme-docs',
            'x-b4m-status-product': 'acme-docs',
          },
        });
      h.domainFetch = redirecting;
      await call(productsRoute, 'POST', DELEGATE, { body: productBody({ statusDomains: ['status.acme.example'] }) });
      const retire = (version: number) =>
        call(productRoute, 'DELETE', DELEGATE, {
          query: keyQuery,
          body: { version, reason: 'The product was shut down' },
        });

      expect(await retire(1)).toMatchObject({
        status: 400,
        body: { code: 'status_product_domains_listed', hosts: ['status.acme.example'] },
      });

      const removed = await call(productRoute, 'PATCH', DELEGATE, {
        query: keyQuery,
        body: { version: 1, reason: 'Status domain taken down', statusDomains: [] },
      });
      expect(removed.status).toBe(200);
      expect(removed.body.product.statusDomains).toEqual([
        expect.objectContaining({ host: 'status.acme.example', removedAt: expect.anything() }),
      ]);
      expect(h.audit.at(-1)).toMatchObject({
        action: 'status.product.edited',
        changes: [{ field: 'statusDomains', before: ['status.acme.example'], after: [] }],
      });

      expect(await retire(2)).toMatchObject({
        status: 400,
        body: { code: 'status_product_domain_redirecting', hosts: ['status.acme.example'] },
      });

      h.domainFetch = async () => {
        throw new Error('getaddrinfo ENOTFOUND');
      };
      const retired = await retire(2);
      expect(retired.status).toBe(200);
      expect(retired.body.product.retiredAt).toBeDefined();
    });

    it('drops a removed status domain on a later domain edit once a check after removal shows no redirect', async () => {
      await call(productsRoute, 'POST', DELEGATE, {
        body: productBody({ statusDomains: ['gone.acme.example', 'still.acme.example'] }),
      });
      const edit = (version: number, statusDomains: string[]) =>
        call(productRoute, 'PATCH', DELEGATE, {
          query: keyQuery,
          body: { version, reason: 'Status domains changed', statusDomains },
        });
      expect((await edit(1, [])).status).toBe(200);

      const stored = await StatusProduct.findOne({ key: 'acme-docs' }).lean();
      const removedAt = stored?.statusDomains?.[0]?.removedAt as Date;
      const checkedAfterRemoval = (host: string, redirectsHere: boolean) =>
        StatusProduct.updateOne(
          { key: 'acme-docs' },
          {
            $set: {
              'statusDomains.$[domain].lastCheck': {
                at: new Date(removedAt.getTime() + 1000),
                verified: false,
                reason: 'unreachable',
                redirectsHere,
              },
            },
          },
          { arrayFilters: [{ 'domain.host': host }] }
        );
      await checkedAfterRemoval('gone.acme.example', false);
      await checkedAfterRemoval('still.acme.example', true);

      const edited = await edit(2, ['new.acme.example']);
      expect(edited.status).toBe(200);
      expect(edited.body.product.statusDomains.map((domain: { host: string }) => domain.host)).toEqual([
        'new.acme.example',
        'still.acme.example',
      ]);
    });

    const publishedExternal = async () => {
      await call(productsRoute, 'POST', DELEGATE, { body: productBody() });
      await call(productEgressRoute, 'POST', FULL_ADMIN, { query: keyQuery, body: egressBody(1) });
      const published = await call(productPublishRoute, 'POST', DELEGATE, { query: keyQuery, body: { version: 2 } });
      expect(published.status).toBe(200);
    };

    it('clears egress as a full admin with a version bump and an audit row, and refuses a delegate', async () => {
      await call(productsRoute, 'POST', DELEGATE, { body: productBody() });
      await call(productEgressRoute, 'POST', FULL_ADMIN, { query: keyQuery, body: egressBody(1) });
      const clearBody = { version: 2, reason: 'The probe target moved' };
      expect((await call(productEgressRoute, 'DELETE', DELEGATE, { query: keyQuery, body: clearBody })).status).toBe(
        403
      );
      const cleared = await call(productEgressRoute, 'DELETE', FULL_ADMIN, { query: keyQuery, body: clearBody });
      expect(cleared.status).toBe(200);
      expect(cleared.body.product.egress).toBeUndefined();
      expect(cleared.body.product.version).toBe(3);
      expect(h.audit.at(-1)).toMatchObject({
        action: 'status.product.egress_cleared',
        changes: [{ field: 'egress', after: null }],
      });
      expect(JSON.stringify(h.audit.at(-1))).not.toContain('docs.example.com');
      const again = await call(productEgressRoute, 'DELETE', FULL_ADMIN, {
        query: keyQuery,
        body: { ...clearBody, version: 3 },
      });
      expect(again.status).toBe(404);
    });

    it('keeps egress on a published external product and refuses an edit that would need it', async () => {
      await publishedExternal();
      const cleared = await call(productEgressRoute, 'DELETE', FULL_ADMIN, {
        query: keyQuery,
        body: { version: 3, reason: 'Remove the probe target' },
      });
      expect(cleared).toMatchObject({
        status: 400,
        body: { message: expect.stringContaining('needs its egress settings') },
      });
      expect((await StatusProduct.findOne({ key: 'acme-docs' }).lean())?.egress).toBeDefined();

      await call(productsRoute, 'POST', DELEGATE, {
        body: productBody({ key: 'acme-api', publicSlug: 'acme-api', hosting: 'hub', monitoring: 'manual' }),
      });
      await call(productPublishRoute, 'POST', DELEGATE, { query: { key: 'acme-api' }, body: { version: 1 } });
      const edit = await call(productRoute, 'PATCH', DELEGATE, {
        query: { key: 'acme-api' },
        body: { version: 2, reason: 'Probe the product', hosting: 'external', monitoring: 'contract' },
      });
      expect(edit).toMatchObject({ status: 400, body: { code: 'status_product_egress_required' } });
    });

    it('refuses an already published product, a stale version and a missing key', async () => {
      await publishedExternal();
      const again = await call(productPublishRoute, 'POST', DELEGATE, { query: keyQuery, body: { version: 3 } });
      expect(again).toMatchObject({ status: 400, body: { message: 'The product is already published' } });
      const stale = await call(productPublishRoute, 'POST', DELEGATE, { query: keyQuery, body: { version: 1 } });
      expect(stale.status).toBe(409);
      const staleEgress = await call(productEgressRoute, 'POST', FULL_ADMIN, { query: keyQuery, body: egressBody(1) });
      expect(staleEgress.status).toBe(409);
      const staleRetire = await call(productRoute, 'DELETE', DELEGATE, {
        query: keyQuery,
        body: { version: 1, reason: 'The product was shut down' },
      });
      expect(staleRetire.status).toBe(409);
      expect((await call(productRoute, 'GET', DELEGATE, { query: { key: 'nope' } })).status).toBe(404);
    });

    it('refuses published-product writes and egress without a recent step-up, and writes no audit row', async () => {
      await publishedExternal();
      h.audit.length = 0;
      h.stepUp.done = false;
      const refused = [
        await call(productEgressRoute, 'POST', FULL_ADMIN, {
          query: keyQuery,
          body: { ...egressBody(3), checkUrl: 'https://docs.example.com/status' },
        }),
        await call(productRoute, 'PATCH', DELEGATE, {
          query: keyQuery,
          body: { version: 3, reason: 'Clearer public name', name: 'Acme documentation' },
        }),
        await call(productRoute, 'DELETE', DELEGATE, {
          query: keyQuery,
          body: { version: 3, reason: 'The product was shut down' },
        }),
      ];
      for (const reply of refused) expect(reply).toMatchObject({ status: 403, body: { code: 'step_up_required' } });
      expect(h.audit).toHaveLength(0);

      await call(productsRoute, 'POST', DELEGATE, { body: productBody({ key: 'acme-blog', publicSlug: 'acme-blog' }) });
      h.stepUp.done = true;
      await call(productEgressRoute, 'POST', FULL_ADMIN, { query: { key: 'acme-blog' }, body: egressBody(1) });
      h.stepUp.done = false;
      const publish = await call(productPublishRoute, 'POST', DELEGATE, {
        query: { key: 'acme-blog' },
        body: { version: 2 },
      });
      expect(publish).toMatchObject({ status: 403, body: { code: 'step_up_required' } });
      const clear = await call(productEgressRoute, 'DELETE', FULL_ADMIN, {
        query: { key: 'acme-blog' },
        body: { version: 2, reason: 'Remove it' },
      });
      expect(clear).toMatchObject({ status: 403, body: { code: 'step_up_required' } });
    });

    it('answers 409 to a duplicate key or public slug on create and refuses blocked text', async () => {
      await call(productsRoute, 'POST', DELEGATE, { body: productBody() });
      const sameKey = await call(productsRoute, 'POST', DELEGATE, { body: productBody({ publicSlug: 'other-slug' }) });
      expect(sameKey.status).toBe(409);
      const sameSlug = await call(productsRoute, 'POST', DELEGATE, { body: productBody({ key: 'acme-blog' }) });
      expect(sameSlug.status).toBe(409);

      const blocked = 'Affecting {component} today.';
      const named = await call(productsRoute, 'POST', DELEGATE, {
        body: productBody({ key: 'acme-api', publicSlug: 'acme-api', name: blocked }),
      });
      expect(named).toMatchObject({ status: 400, body: { code: 'status_text_invalid' } });
      const siteNamed = await call(productsRoute, 'POST', DELEGATE, {
        body: productBody({
          key: 'acme-api',
          publicSlug: 'acme-api',
          sites: [{ key: 'main', publicSlug: 'main', name: blocked, url: 'https://docs.example.com', order: 0 }],
        }),
      });
      expect(siteNamed).toMatchObject({ status: 400, body: { code: 'status_text_invalid' } });
      for (const patch of [{ name: blocked }, { description: blocked }]) {
        const reply = await call(productRoute, 'PATCH', DELEGATE, {
          query: keyQuery,
          body: { version: 1, reason: 'Clearer public name', ...patch },
        });
        expect(reply).toMatchObject({ status: 400, body: { code: 'status_text_invalid' } });
      }
    });

    it('refuses credentials and IP addresses in the egress and credentials in product urls', async () => {
      await call(productsRoute, 'POST', DELEGATE, { body: productBody() });
      const refuse = async (overrides: Record<string, unknown>) =>
        await call(productEgressRoute, 'POST', FULL_ADMIN, {
          query: keyQuery,
          body: { ...egressBody(1), ...overrides },
        });
      const refused = (reply: Reply, text: string) => {
        expect(reply.status).toBe(400);
        expect(JSON.stringify(reply.body)).toContain(text);
      };
      refused(await refuse({ checkUrl: 'https://admin:s3cret@docs.example.com/health' }), 'user name or password');
      refused(
        await refuse({ checkUrl: 'https://169.254.169.254/latest', allowedHosts: ['169.254.169.254'] }),
        'not an IP address'
      );
      refused(await refuse({ allowedHosts: ['docs.example.com', '10.0.0.1'] }), 'not an IP address');
      refused(await refuse({ checkUrl: 'http://docs.example.com/health' }), 'https address');
      const site = await call(productsRoute, 'POST', DELEGATE, {
        body: productBody({
          key: 'acme-api',
          publicSlug: 'acme-api',
          sites: [{ key: 'main', publicSlug: 'main', name: 'Docs', url: 'https://u:p@docs.example.com', order: 0 }],
        }),
      });
      expect(site.status).toBe(400);
      expect(JSON.stringify(site.body)).toContain('user name or password');
    });

    it('keeps egress and contact details out of the audit rows as plain text', async () => {
      await call(productsRoute, 'POST', DELEGATE, { body: productBody() });
      await call(productEgressRoute, 'POST', FULL_ADMIN, {
        query: keyQuery,
        body: { ...egressBody(1), credentialRef: 'docs/probe-token' },
      });
      await call(productRoute, 'PATCH', DELEGATE, {
        query: keyQuery,
        body: { version: 2, reason: 'New contact', contactEmail: 'new-owner@example.com' },
      });
      const text = JSON.stringify(h.audit);
      for (const secret of ['docs/probe-token', 'docs.example.com/health', 'new-owner@example.com']) {
        expect(text).not.toContain(secret);
      }
    });

    it('links a connected app and shows its open alerts and the last check result in the detail', async () => {
      await OAuthClientModel.deleteMany({});
      await SideAppAlertState.deleteMany({});
      await StatusProbeResult.deleteMany({});
      const unknown = await call(productsRoute, 'POST', DELEGATE, {
        body: productBody({ linkedClientId: 'b4m_acme_00000000' }),
      });
      expect(unknown).toMatchObject({ status: 400, body: { message: 'Unknown connected app: b4m_acme_00000000' } });

      await OAuthClientModel.collection.insertOne({
        clientId: 'b4m_acme_1234abcd',
        clientSecretHash: 'x',
        name: 'Acme',
        redirectUris: ['https://docs.example.com/cb'],
      });
      const sites = [
        {
          key: 'main',
          publicSlug: 'main',
          name: 'Docs site',
          url: 'https://docs.example.com',
          order: 0,
          probeKeys: ['acme.contract'],
        },
      ];
      const created = await call(productsRoute, 'POST', DELEGATE, {
        body: productBody({ linkedClientId: 'b4m_acme_1234abcd', sites }),
      });
      expect(created.status).toBe(201);
      expect(created.body.product.linkedClientId).toBe('b4m_acme_1234abcd');

      const at = new Date('2026-12-04T10:00:00Z');
      await SideAppAlertState.create([
        { scope: 'b4m_acme_1234abcd', rule: 'silent', open: true, openedAt: at },
        { scope: 'b4m_acme_1234abcd', rule: 'failing', openedAt: at, resolvedAt: at },
        { scope: 'b4m_other_00000000', rule: 'failing', open: true, openedAt: at },
      ]);
      await StatusProbeResult.create([
        {
          probeKey: 'acme.contract',
          componentKey: 'x',
          tier: 'detailed',
          at,
          scheduledAt: at,
          outcome: 'ok',
          expiresAt: at,
        },
        {
          probeKey: 'acme.contract',
          componentKey: 'x',
          tier: 'detailed',
          at: new Date(at.getTime() + 60_000),
          scheduledAt: at,
          outcome: 'fail',
          statusCode: 503,
          expiresAt: new Date(Date.now() + 86_400_000),
        },
        {
          probeKey: 'product:acme-docs',
          componentKey: 'product:acme-docs',
          tier: 'admin',
          at,
          scheduledAt: at,
          outcome: 'skipped',
          errorClass: 'blocked_address',
          expiresAt: new Date(Date.now() + 86_400_000),
        },
      ]);

      const detail = await call(productRoute, 'GET', SUPPORT, { query: keyQuery });
      expect(detail.body.lastCheck.product).toEqual({
        probeKey: 'product:acme-docs',
        result: expect.objectContaining({ outcome: 'skipped', errorClass: 'blocked_address' }),
      });
      expect(detail.status).toBe(200);
      expect(detail.body.openAlerts).toEqual([expect.objectContaining({ rule: 'silent' })]);
      expect(detail.body.lastCheck.results).toEqual([
        expect.objectContaining({
          siteKey: 'main',
          probeKey: 'acme.contract',
          result: expect.objectContaining({ outcome: 'fail', statusCode: 503 }),
        }),
      ]);

      const unlinked = await call(productRoute, 'PATCH', DELEGATE, {
        query: keyQuery,
        body: { version: 1, reason: 'The app was replaced', linkedClientId: '' },
      });
      expect(unlinked.status).toBe(200);
      expect(unlinked.body.product.linkedClientId).toBeUndefined();
      expect((await call(productRoute, 'GET', SUPPORT, { query: keyQuery })).body.openAlerts).toEqual([]);
    });

    describe('a hub-hosted derived product needs a dependency', () => {
      const dependencyRequired = {
        status: 400,
        body: {
          code: 'status_product_dependency_required',
          message: expect.stringContaining('at least one component'),
        },
      };
      const hubDerived = (overrides: Record<string, unknown> = {}) =>
        productBody({ hosting: 'hub', monitoring: 'derived', ...overrides });

      it('refuses to create one with no dependency, listed empty or omitted, and stores nothing', async () => {
        const empty = await call(productsRoute, 'POST', DELEGATE, { body: hubDerived({ dependsOn: [] }) });
        expect(empty).toMatchObject(dependencyRequired);
        const withoutDependsOn: Record<string, unknown> = hubDerived();
        delete withoutDependsOn.dependsOn;
        const omitted = await call(productsRoute, 'POST', DELEGATE, { body: withoutDependsOn });
        expect(omitted).toMatchObject(dependencyRequired);
        expect(await StatusProduct.countDocuments()).toBe(0);
        expect(h.audit).toEqual([]);
      });

      it('creates every other monitoring mode, and an externally hosted derived product, with no dependency', async () => {
        const cases = [
          { hosting: 'hub', monitoring: 'contract' },
          { hosting: 'hub', monitoring: 'static' },
          { hosting: 'hub', monitoring: 'alias' },
          { hosting: 'hub', monitoring: 'manual' },
          { hosting: 'external', monitoring: 'derived' },
        ];
        for (const [index, mode] of cases.entries()) {
          const key = `acme-mode-${index}`;
          const created = await call(productsRoute, 'POST', DELEGATE, {
            body: productBody({ key, publicSlug: key, dependsOn: [], ...mode }),
          });
          expect(created.status).toBe(201);
          expect(created.body.product).toMatchObject({ ...mode, dependsOn: [] });
        }
      });

      it('refuses a patch that leaves one without a dependency and keeps its version', async () => {
        expect((await call(productsRoute, 'POST', DELEGATE, { body: hubDerived() })).status).toBe(201);
        const cleared = await call(productRoute, 'PATCH', DELEGATE, {
          query: keyQuery,
          body: { version: 1, reason: 'Drop the dependency', dependsOn: [] },
        });
        expect(cleared).toMatchObject(dependencyRequired);
        expect(await StatusProduct.findOne({ key: 'acme-docs' }).lean()).toMatchObject({
          version: 1,
          dependsOn: ['web-app'],
        });

        const manual = productBody({ key: 'acme-api', publicSlug: 'acme-api', hosting: 'hub', monitoring: 'manual' });
        await call(productsRoute, 'POST', DELEGATE, { body: { ...manual, dependsOn: [] } });
        const switched = await call(productRoute, 'PATCH', DELEGATE, {
          query: { key: 'acme-api' },
          body: { version: 1, reason: 'Derive the state', monitoring: 'derived' },
        });
        expect(switched).toMatchObject(dependencyRequired);
        expect(await StatusProduct.findOne({ key: 'acme-api' }).lean()).toMatchObject({
          version: 1,
          monitoring: 'manual',
        });
        const withDependency = await call(productRoute, 'PATCH', DELEGATE, {
          query: { key: 'acme-api' },
          body: { version: 1, reason: 'Derive the state', monitoring: 'derived', dependsOn: ['web-app'] },
        });
        expect(withDependency.status).toBe(200);
        expect(withDependency.body.product).toMatchObject({
          version: 2,
          monitoring: 'derived',
          dependsOn: ['web-app'],
        });
      });

      it('refuses to publish or edit a stored one with no dependency until a dependency is added', async () => {
        await call(productsRoute, 'POST', DELEGATE, {
          body: productBody({ hosting: 'hub', monitoring: 'manual', dependsOn: [] }),
        });
        await StatusProduct.updateOne({ key: 'acme-docs' }, { $set: { monitoring: 'derived' } });

        const publish = await call(productPublishRoute, 'POST', DELEGATE, { query: keyQuery, body: { version: 1 } });
        expect(publish).toMatchObject(dependencyRequired);
        expect((await StatusProduct.findOne({ key: 'acme-docs' }).lean())?.lifecycle).toBe('pending');

        const unchanged = await call(productRoute, 'PATCH', DELEGATE, {
          query: keyQuery,
          body: { version: 1, reason: 'No change', name: 'Acme docs' },
        });
        expect(unchanged).toMatchObject({ status: 200, body: { product: { version: 1 } } });
        const renamed = await call(productRoute, 'PATCH', DELEGATE, {
          query: keyQuery,
          body: { version: 1, reason: 'Rename it', name: 'Acme documentation' },
        });
        expect(renamed).toMatchObject(dependencyRequired);
        const fixed = await call(productRoute, 'PATCH', DELEGATE, {
          query: keyQuery,
          body: { version: 1, reason: 'Rename it', name: 'Acme documentation', dependsOn: ['web-app'] },
        });
        expect(fixed).toMatchObject({ status: 200, body: { product: { version: 2, dependsOn: ['web-app'] } } });
        const published = await call(productPublishRoute, 'POST', DELEGATE, { query: keyQuery, body: { version: 2 } });
        expect(published).toMatchObject({ status: 200, body: { product: { lifecycle: 'published', version: 3 } } });
      });

      it('refuses an edit to a published one before asking for step-up', async () => {
        await call(productsRoute, 'POST', DELEGATE, {
          body: productBody({ hosting: 'hub', monitoring: 'manual', dependsOn: [] }),
        });
        await StatusProduct.updateOne(
          { key: 'acme-docs' },
          { $set: { monitoring: 'derived', lifecycle: 'published' } }
        );
        h.stepUp.done = false;
        h.stepUp.calls.length = 0;

        const renamed = await call(productRoute, 'PATCH', DELEGATE, {
          query: keyQuery,
          body: { version: 1, reason: 'Rename it', name: 'Acme documentation' },
        });
        expect(renamed).toMatchObject(dependencyRequired);
        expect(h.stepUp.calls).toHaveLength(0);
      });

      it('refuses to move an externally hosted derived product with no dependency onto the hub', async () => {
        const created = await call(productsRoute, 'POST', DELEGATE, {
          body: productBody({ hosting: 'external', monitoring: 'derived', dependsOn: [] }),
        });
        expect(created.status).toBe(201);
        const moved = await call(productRoute, 'PATCH', DELEGATE, {
          query: keyQuery,
          body: { version: 1, reason: 'Host it here', hosting: 'hub' },
        });
        expect(moved).toMatchObject(dependencyRequired);
        expect(await StatusProduct.findOne({ key: 'acme-docs' }).lean()).toMatchObject({
          version: 1,
          hosting: 'external',
        });
      });

      it('refuses to publish one whose only dependency was retired after it was saved', async () => {
        expect((await call(productsRoute, 'POST', DELEGATE, { body: hubDerived() })).status).toBe(201);
        await StatusComponent.updateOne({ key: 'web-app' }, { $set: { retiredAt: new Date() } });

        const publish = await call(productPublishRoute, 'POST', DELEGATE, { query: keyQuery, body: { version: 1 } });
        expect(publish).toMatchObject(dependencyRequired);
        expect((await StatusProduct.findOne({ key: 'acme-docs' }).lean())?.lifecycle).toBe('pending');
      });
    });

    it('keeps product writes from a support reader and reads from an org admin, and refuses API keys', async () => {
      expect((await call(productsRoute, 'POST', SUPPORT, { body: productBody() })).status).toBe(403);
      expect((await call(productsRoute, 'GET', ORG_ADMIN)).status).toBe(403);
      for (const route of [productsRoute, productRoute, productEgressRoute, productPublishRoute]) {
        expect((await call(route, 'POST', FULL_ADMIN, { query: keyQuery, apiKey: true })).status).toBe(401);
      }
      expect(await StatusProduct.countDocuments()).toBe(0);
    });
  });
});
