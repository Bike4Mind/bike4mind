// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createMocks } from 'node-mocks-http';

type RouteFn = (req: unknown, res: unknown) => unknown;
type Handler = (req: unknown, res: unknown) => Promise<void>;

const h = vi.hoisted(() => ({
  findById: vi.fn(),
  findBySlug: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
  resolveMailSender: vi.fn(),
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
    listTemplates: vi.fn(),
  },
  emailJobRepository: { hasLiveJobForTemplate: vi.fn().mockResolvedValue(false) },
}));
vi.mock('@bike4mind/server-utils/utils/adminAudit', () => ({
  recordAdminActionFromRequest: vi.fn(),
  definedKeys: (data: Record<string, unknown>) => Object.keys(data).filter(key => data[key] !== undefined),
}));
vi.mock('@bike4mind/server-utils/utils/mailer/sender', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/server-utils/utils/mailer/sender')>()),
  resolveMailSender: h.resolveMailSender,
}));

import indexHandler from '../index';
import idHandler from '../[id]';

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
  h.resolveMailSender.mockResolvedValue({ from: 'Example <noreply@example.com>', source: 'setting' });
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
      'The from address must use the sending domain (example.com).'
    );
    expect(h.create).not.toHaveBeenCalled();
  });

  it('refuses a from address on another domain when updating', async () => {
    await expect(call(idHandler, 'PUT', { fromAddress: 'news@attacker.test' })).rejects.toThrow(
      'The from address must use the sending domain (example.com).'
    );
    expect(h.update).not.toHaveBeenCalled();
  });

  it('checks a partial update against the saved sender', async () => {
    h.findById.mockResolvedValue({ id: 'tpl-1', name: 'Newsletter', fromAddress: 'news@old.test' });

    await expect(call(idHandler, 'PUT', { subject: 'New subject' })).rejects.toThrow(/sending domain/);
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
