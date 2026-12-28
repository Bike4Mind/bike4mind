// @vitest-environment node
/**
 * The send routes with the real send check (sendSafeguards.test.ts mocks it): who may send outside the staff domains.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createMocks } from 'node-mocks-http';

type RouteFn = (req: unknown, res: unknown) => unknown;
type Handler = (req: unknown, res: unknown) => Promise<void>;

const h = vi.hoisted(() => ({
  findById: vi.fn(),
  claim: vi.fn(),
  sendToQueue: vi.fn(),
  resolveEligible: vi.fn(),
}));

vi.mock('@server/middlewares/adminApi', () => ({
  adminApi: () => ({ post: (fn: RouteFn) => fn }),
}));
vi.mock('@bike4mind/database', () => ({
  emailJobRepository: {
    findById: h.findById,
    claimForSending: h.claim,
    claimForStart: h.claim,
    claimForSchedule: h.claim,
    findSendable: h.claim,
  },
  withTransaction: (fn: () => Promise<unknown>) => fn(),
}));
vi.mock('@bike4mind/database/models/infra/email/EmailTemplateModel', () => ({
  emailTemplateRepository: { findById: vi.fn().mockResolvedValue(null) },
}));
vi.mock('@bike4mind/database/models/infra/email/EmailSendAttemptModel', () => ({
  emailSendAttemptRepository: { hasDeliveredToRealRecipients: vi.fn().mockResolvedValue(false) },
}));
vi.mock('@bike4mind/server-utils/email/emailRecipients', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/server-utils/email/emailRecipients')>()),
  resolveEligibleRecipients: h.resolveEligible,
}));
vi.mock('@bike4mind/server-utils/utils/sqs', () => ({ sendToQueue: h.sendToQueue }));
vi.mock('@bike4mind/server-utils/utils/dlqRegistry', () => ({
  getSourceQueueUrl: (name: string) => `queue://${name}`,
}));
vi.mock('@bike4mind/server-utils/utils/adminAudit', () => ({ recordAdminActionFromRequest: vi.fn() }));

import { markChatDispatch, markInProcessDispatch } from '@bike4mind/server-utils/auth/dispatchMarker';
import sendHandler from '../send';
import startHandler from '../start';
import scheduleHandler from '../schedule';
import testSendHandler from '../test-send';

const BROWSER = 'Mozilla/5.0 (Macintosh)';
const AUDIENCE = 50;
const job = {
  id: 'job-1',
  name: 'Launch',
  templateId: 'tpl-1',
  category: 'newsletter',
  recipientFilter: { allUsers: true },
  testEmailAddresses: [],
  status: 'draft',
  updatedAt: new Date('2026-01-01T00:00:00Z'),
};

type Caller = { headers?: Record<string, string>; mark?: (req: object) => void };
const desktop: Caller = { headers: { 'user-agent': 'b4m-desktop/1.0.0' } };
const agents: [string, Caller][] = [
  ['Desktop', desktop],
  ['Desktop beside a browser user agent', { headers: { 'user-agent': BROWSER, 'x-b4m-client': 'b4m-desktop/1.0.0' } }],
  ['Desktop headless host', { headers: { 'user-agent': 'b4m-host/1.0.0', 'x-b4m-client': 'b4m-host/1.0.0' } }],
  ['CLI', { headers: { 'user-agent': 'b4m-cli/1.0.0' } }],
  ['MCP dispatch', { mark: markInProcessDispatch }],
  // Stands in for the server-side chat adapter, which marks the request it dispatches.
  ['chat dispatch', { mark: markChatDispatch }],
];

const scheduledAt = () => new Date(Date.now() + 3_600_000).toISOString();
const routes: [string, unknown, () => Record<string, unknown>][] = [
  ['send', sendHandler, () => ({ confirmRecipientCount: AUDIENCE })],
  ['start', startHandler, () => ({ confirmRecipientCount: AUDIENCE })],
  ['schedule', scheduleHandler, () => ({ confirmRecipientCount: AUDIENCE, scheduledAt: scheduledAt() })],
  ['test-send', testSendHandler, () => ({ testRecipients: ['jane@outside.example'] })],
];

const call = async (handler: unknown, body: Record<string, unknown>, { headers, mark }: Caller) => {
  const { req, res } = createMocks({ method: 'POST', query: { id: 'job-1' }, body, headers });
  Object.assign(req, { user: { id: 'admin-1', isAdmin: true, name: 'Admin', email: 'a@staff.example' } });
  mark?.(req);
  await (handler as Handler)(req, res);
  return res;
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('NEXT_PUBLIC_INTERNAL_STAFF_DOMAINS', 'staff.example');
  h.findById.mockResolvedValue(job);
  h.claim.mockResolvedValue(job);
  h.resolveEligible.mockResolvedValue(
    Array.from({ length: AUDIENCE }, (_, i) => ({ id: `u${i}`, type: 'user', email: `u${i}@outside.example` }))
  );
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe.each(routes)('POST /api/admin/email/jobs/:id/%s', (_route, handler, body) => {
  it.each(agents)('refuses a %s send outside the staff domains', async (_agent, caller) => {
    await expect(call(handler, body(), caller)).rejects.toMatchObject({
      statusCode: 403,
      additionalInfo: { errorCode: 'internal_only_for_agents' },
    });
    expect(h.claim).not.toHaveBeenCalled();
    expect(h.sendToQueue).not.toHaveBeenCalled();
  });

  it('lets a person in the admin console go ahead', async () => {
    const res = await call(handler, body(), { headers: { 'user-agent': BROWSER } });

    expect(res._getStatusCode()).toBe(200);
    expect(h.claim).toHaveBeenCalledTimes(1);
  });
});

describe('POST /api/admin/email/jobs/:id/send', () => {
  it('still asks a person for the typed count', async () => {
    await expect(call(sendHandler, {}, { headers: { 'user-agent': BROWSER } })).rejects.toThrow(
      `This audience has ${AUDIENCE} recipients`
    );
    expect(h.sendToQueue).not.toHaveBeenCalled();
  });

  it('lets Desktop send to internal staff', async () => {
    h.resolveEligible.mockResolvedValue([{ id: 'u1', type: 'user', email: 'ann@staff.example' }]);
    await call(sendHandler, { recipientFilter: { segment: 'internal_staff' } }, desktop);

    expect(h.sendToQueue).toHaveBeenCalledWith('queue://emailJobQueue', expect.objectContaining({ staffOnly: true }));
  });
});
