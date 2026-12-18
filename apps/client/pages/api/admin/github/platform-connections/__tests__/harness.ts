import { vi } from 'vitest';
import { createMocks } from 'node-mocks-http';

type Next = (err?: unknown) => void;
type Middleware = (req: unknown, res: unknown, next: Next) => unknown;
export type Route = (req: unknown, res: unknown) => unknown;

type Chain = ((req: { method: string }, res: unknown) => Promise<unknown>) & {
  use: (fn: Middleware) => Chain;
  get: (fn: Route) => Chain;
  post: (fn: Route) => Chain;
  put: (fn: Route) => Chain;
  delete: (fn: Route) => Chain;
};

/** baseApi stand-in that runs `.use` middlewares (so the real adminApi permission check runs) and then the method handler. */
export const baseApiOptions: { last?: Record<string, unknown> } = {};

export const baseApiMock = {
  baseApi: (options?: Record<string, unknown>) => {
    baseApiOptions.last = options;
    const middlewares: Middleware[] = [];
    const routes: Record<string, Route> = {};
    const chain = (async (req: { method: string }, res: unknown) => {
      let index = 0;
      const next: Next = err => {
        if (err) throw err;
        const mw = middlewares[index++];
        if (mw) mw(req, res, next);
      };
      next();
      return routes[req.method](req, res);
    }) as Chain;
    chain.use = (fn: Middleware) => (middlewares.push(fn), chain);
    for (const [name, method] of [
      ['get', 'GET'],
      ['post', 'POST'],
      ['put', 'PUT'],
      ['delete', 'DELETE'],
    ] as const) {
      chain[name] = (fn: Route) => ((routes[method] = fn), chain);
    }
    return chain;
  },
};

export const ADMIN = { id: 'admin-1', isAdmin: true };
export const NON_ADMIN = { id: 'user-1', isAdmin: false };

export const call = async (
  handler: unknown,
  opts: { method: string; body?: unknown; query?: Record<string, string>; user?: unknown }
) => {
  const { req, res } = createMocks({ method: opts.method as 'GET', body: opts.body as never, query: opts.query });
  (req as unknown as Record<string, unknown>).user = opts.user ?? ADMIN;
  await (handler as Route)(req, res);
  return { req, res };
};

export const noopRateLimit = { rateLimit: () => (_req: unknown, _res: unknown, next: () => void) => next() };
export const loggerMock = {
  Logger: class {
    info = vi.fn();
    error = vi.fn();
  },
};
