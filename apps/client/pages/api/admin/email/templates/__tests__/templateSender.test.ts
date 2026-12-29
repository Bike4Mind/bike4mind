// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createMocks } from 'node-mocks-http';

type RouteFn = (req: unknown, res: unknown) => unknown;
type Handler = (req: unknown, res: unknown) => Promise<void>;

const h = vi.hoisted(() => ({
  findById: vi.fn(),
  findBySlug: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
  listTemplates: vi.fn(),
  settingReads: [] as string[],
  settings: {} as Record<string, unknown>,
}));

vi.mock('@server/middlewares/adminApi', () => ({
  adminApi: () => {
    const routes: Record<string, RouteFn> = {};
    const chain = Object.assign(
      (req: unknown, res: unknown) => routes[(req as { method?: string }).method ?? 'GET']?.(req, res),
      {
        get: (fn: RouteFn) => ((routes.GET = fn), chain),
        post: (fn: RouteFn) => ((routes.POST = fn), chain),
        put: (fn: RouteFn) => ((routes.PUT = fn), chain),
        delete: (fn: RouteFn) => ((routes.DELETE = fn), chain),
      }
    );
    return chain;
  },
}));
vi.mock('@bike4mind/database', () => ({
  emailTemplateRepository: {
    findById: h.findById,
    findBySlug: h.findBySlug,
    create: h.create,
    update: h.update,
    listTemplates: h.listTemplates,
  },
  // The real sender checks run against these settings.
  adminSettingsRepository: {
    findOne: async ({ settingName }: { settingName: string }) => {
      h.settingReads.push(settingName);
      return settingName in h.settings ? { settingName, settingValue: h.settings[settingName] } : null;
    },
  },
  emailJobRepository: { hasLiveJobForTemplate: vi.fn().mockResolvedValue(false) },
}));
vi.mock('@bike4mind/server-utils/utils/adminAudit', () => ({
  recordAdminActionFromRequest: vi.fn(),
  definedKeys: (data: Record<string, unknown>) => Object.keys(data).filter(key => data[key] !== undefined),
}));
import { Config } from '@bike4mind/server-utils/utils/config';
import indexHandler from '../index';
import idHandler from '../[id]';
import cloneHandler from '../[id]/clone';

const call = async (handler: unknown, method: 'POST' | 'PUT', body: Record<string, unknown>) => {
  const { req, res } = createMocks({ method, query: { id: 'tpl-1' }, body });
  (req as unknown as { user: { id: string } }).user = { id: 'admin-1' };
  await (handler as Handler)(req, res);
  return res;
};

const newTemplate = {
  name: 'Newsletter',
  slug: 'newsletter',
  subject: 'News',
  htmlContent: '<p>Hi</p>',
  category: 'newsletter',
};

beforeEach(() => {
  vi.clearAllMocks();
  h.settingReads = [];
  h.settings = { mailFrom: 'Example <noreply@example.com>' };
  h.findBySlug.mockResolvedValue(null);
  h.create.mockImplementation(async (data: Record<string, unknown>) => ({ id: 'tpl-1', ...data }));
  h.findById.mockResolvedValue({
    id: 'tpl-1',
    name: 'Newsletter',
    slug: 'newsletter',
    fromAddress: 'news@example.com',
  });
  h.update.mockImplementation(async (data: Record<string, unknown>) => ({ name: 'Newsletter', ...data }));
});

afterEach(() => {
  vi.restoreAllMocks();
});

const unsetMailFrom = () => {
  h.settings = {};
  vi.spyOn(Config, 'MAIL_FROM', 'get').mockReturnValue(undefined as unknown as string);
};

describe('template sender fields', () => {
  it('saves a sender on the sending domain, trimmed, with blanks left unset', async () => {
    const res = await call(indexHandler, 'POST', {
      ...newTemplate,
      fromName: ' Product team ',
      fromAddress: 'news@example.com',
      replyTo: '',
    });

    expect(res._getStatusCode()).toBe(201);
    expect(h.create).toHaveBeenCalledWith(
      expect.objectContaining({ fromName: 'Product team', fromAddress: 'news@example.com' })
    );
    expect(h.create.mock.calls[0][0]).not.toHaveProperty('replyTo');
  });

  it('refuses a from address on another domain when creating', async () => {
    await expect(call(indexHandler, 'POST', { ...newTemplate, fromAddress: 'news@attacker.test' })).rejects.toThrow(
      "The from address must use the global sender's domain or one of the Campaign Sending Domains."
    );
    expect(h.create).not.toHaveBeenCalled();
  });

  it('refuses a from address on another domain when updating', async () => {
    await expect(call(idHandler, 'PUT', { fromAddress: 'news@attacker.test' })).rejects.toThrow(
      "The from address must use the global sender's domain or one of the Campaign Sending Domains."
    );
    expect(h.update).not.toHaveBeenCalled();
  });

  it('checks a partial update against the saved sender', async () => {
    h.findById.mockResolvedValue({ id: 'tpl-1', name: 'Newsletter', fromAddress: 'news@old.test' });

    await expect(call(idHandler, 'PUT', { subject: 'New subject' })).rejects.toThrow(/Campaign Sending Domains/);
  });

  it('accepts a from address on a configured sending domain', async () => {
    h.settings.campaignSenderDomains = ['example.org'];

    const res = await call(indexHandler, 'POST', { ...newTemplate, fromAddress: 'news@example.org' });

    expect(res._getStatusCode()).toBe(201);
    expect(h.create).toHaveBeenCalledWith(expect.objectContaining({ fromAddress: 'news@example.org' }));
  });

  it('saves a from name alone when no global sender is configured at all', async () => {
    unsetMailFrom();

    const res = await call(indexHandler, 'POST', { ...newTemplate, fromName: 'News' });

    expect(res._getStatusCode()).toBe(201);
    expect(h.create).toHaveBeenCalledWith(expect.objectContaining({ fromName: 'News' }));
  });

  it('refuses a from address on a blocked domain even when it is configured', async () => {
    h.settings.campaignSenderDomains = ['example.org'];
    h.settings.campaignBlockedSenderDomains = ['example.org'];

    await expect(call(indexHandler, 'POST', { ...newTemplate, fromAddress: 'news@example.org' })).rejects.toThrow(
      'Campaigns cannot send from example.org; it is a blocked sending domain.'
    );
    expect(h.create).not.toHaveBeenCalled();
  });

  it('refuses a from name alone when the global sender domain is blocked', async () => {
    h.settings.campaignBlockedSenderDomains = ['example.com'];

    await expect(call(indexHandler, 'POST', { ...newTemplate, fromName: 'News' })).rejects.toThrow(
      'Campaigns cannot send from example.com; it is a blocked sending domain.'
    );
    expect(h.create).not.toHaveBeenCalled();
  });

  it('clears a field with an empty string, so the campaign falls back to the global sender', async () => {
    const res = await call(idHandler, 'PUT', { fromAddress: '', replyTo: 'hello@partner.test' });

    expect(res._getStatusCode()).toBe(200);
    expect(h.update).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'tpl-1', fromAddress: '', replyTo: 'hello@partner.test' })
    );
  });
});

describe('template preheader', () => {
  it('persists a trimmed preheader on create', async () => {
    const res = await call(indexHandler, 'POST', { ...newTemplate, preheader: '  Short teaser  ' });
    expect(res._getStatusCode()).toBe(201);
    expect(h.create).toHaveBeenCalledWith(expect.objectContaining({ preheader: 'Short teaser' }));
  });

  it('saves a preheader on update and clears it with an empty string', async () => {
    await call(idHandler, 'PUT', { preheader: 'Short teaser' });
    expect(h.update).toHaveBeenLastCalledWith(expect.objectContaining({ preheader: 'Short teaser' }));
    await call(idHandler, 'PUT', { preheader: '' });
    expect(h.update).toHaveBeenLastCalledWith(expect.objectContaining({ preheader: '' }));
  });

  it('leaves the preheader alone when an update omits it', async () => {
    await call(idHandler, 'PUT', { name: 'Renamed' });
    expect(h.update).toHaveBeenCalledOnce();
    expect(h.update.mock.calls[0][0]).not.toHaveProperty('preheader');
  });

  it('refuses a preheader over 255 characters on create and update', async () => {
    const long = 'x'.repeat(256);
    await expect(call(indexHandler, 'POST', { ...newTemplate, preheader: long })).rejects.toThrow(/preheader/);
    await expect(call(idHandler, 'PUT', { preheader: long })).rejects.toThrow();
    expect(h.create).not.toHaveBeenCalled();
    expect(h.update).not.toHaveBeenCalled();
  });
});

describe('template GET resolved sender', () => {
  const get = async () => {
    const { req, res } = createMocks({ method: 'GET', query: { id: 'tpl-1' } });
    await (idHandler as unknown as Handler)(req, res);
    return res._getJSONData();
  };

  it('returns the template with the sender a campaign will use', async () => {
    h.findById.mockResolvedValue({
      id: 'tpl-1',
      name: 'Newsletter',
      fromName: 'News',
      fromAddress: 'news@example.com',
    });

    expect(await get()).toMatchObject({
      id: 'tpl-1',
      fromAddress: 'news@example.com',
      resolvedSender: { from: '"News" <news@example.com>', source: 'template' },
    });
  });

  it('falls back to the global sender when the template sets none', async () => {
    h.findById.mockResolvedValue({ id: 'tpl-1', name: 'Newsletter' });

    expect((await get()).resolvedSender).toEqual({ from: 'Example <noreply@example.com>', source: 'global' });
  });

  it('still returns the template when no global sender is configured at all', async () => {
    unsetMailFrom();
    h.findById.mockResolvedValue({ id: 'tpl-1', name: 'Newsletter' });

    expect(await get()).toEqual({
      id: 'tpl-1',
      name: 'Newsletter',
      resolvedSender: { from: '', source: 'global' },
    });
  });

  it('reports a saved sender the send would ignore', async () => {
    h.findById.mockResolvedValue({ id: 'tpl-1', name: 'Newsletter', fromAddress: 'news@example.org' });

    expect((await get()).resolvedSender).toEqual({
      from: 'Example <noreply@example.com>',
      source: 'global',
      ignoredReason: "The from address must use the global sender's domain or one of the Campaign Sending Domains.",
    });
  });
});

describe('template list GET resolved senders', () => {
  const list = async (data: Record<string, unknown>[]) => {
    h.listTemplates.mockResolvedValue({ data, meta: { currentPage: 1, totalPages: 1, total: data.length } });
    const { req, res } = createMocks({ method: 'GET', query: {} });
    await (indexHandler as unknown as Handler)(req, res);
    return res._getJSONData();
  };

  it('adds the sender each template sends with and keeps the rest of the response', async () => {
    const body = await list([
      { id: 'own', name: 'Own', fromName: 'News', fromAddress: 'news@example.com' },
      { id: 'none', name: 'None' },
      { id: 'ignored', name: 'Ignored', fromAddress: 'news@example.org' },
    ]);

    expect(body.meta).toEqual({ currentPage: 1, totalPages: 1, total: 3 });
    expect(body.data).toEqual([
      {
        id: 'own',
        name: 'Own',
        fromName: 'News',
        fromAddress: 'news@example.com',
        resolvedSender: { from: '"News" <news@example.com>', source: 'template' },
      },
      { id: 'none', name: 'None', resolvedSender: { from: 'Example <noreply@example.com>', source: 'global' } },
      {
        id: 'ignored',
        name: 'Ignored',
        fromAddress: 'news@example.org',
        resolvedSender: {
          from: 'Example <noreply@example.com>',
          source: 'global',
          ignoredReason: "The from address must use the global sender's domain or one of the Campaign Sending Domains.",
        },
      },
    ]);
  });

  it('reads the sending policy once however many templates are listed', async () => {
    await list([{ id: 'a' }]);
    const readsForOne = h.settingReads.length;
    expect(readsForOne).toBeGreaterThan(0);

    h.settingReads = [];
    await list([{ id: 'a' }, { id: 'b' }, { id: 'c' }]);
    expect(h.settingReads).toHaveLength(readsForOne);
  });

  it('returns an empty page without reading the policy', async () => {
    expect((await list([])).data).toEqual([]);
    expect(h.settingReads).toEqual([]);
  });

  it('still lists templates when no global sender is configured at all', async () => {
    unsetMailFrom();

    expect((await list([{ id: 'a' }])).data).toEqual([{ id: 'a', resolvedSender: { from: '', source: 'global' } }]);
  });
});

describe('template clone sender', () => {
  const SENDER = { fromName: 'Jane Roe at Acme', replyTo: 'jane@example.com' };

  it.each([
    ['keeps the sender of a newsletter with a reply-to', { newsletterIssueId: 'issue-1', ...SENDER }, SENDER.fromName],
    [
      'drops a newsletter sender name that has no reply-to',
      { newsletterIssueId: 'issue-1', fromName: 'Jane Roe' },
      undefined,
    ],
    ['keeps a sender name alone on any other template', { fromName: 'Product team' }, 'Product team'],
  ])('%s', async (_case, stored, fromName) => {
    h.findById.mockResolvedValue({ ...newTemplate, id: 'tpl-1', ...stored });
    await call(cloneHandler, 'POST', {});
    expect(h.create.mock.calls[0][0].fromName).toBe(fromName);
  });
});
