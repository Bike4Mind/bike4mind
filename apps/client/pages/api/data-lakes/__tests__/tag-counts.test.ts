// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest';

const {
  mockResolveAccessibleLakes,
  mockResolvePanelLakes,
  mockQueryDataLakeTagCounts,
  mockQueryScopedDataLakeTagCounts,
} = vi.hoisted(() => ({
  mockResolveAccessibleLakes: vi.fn(),
  mockResolvePanelLakes: vi.fn(),
  mockQueryDataLakeTagCounts: vi.fn(),
  mockQueryScopedDataLakeTagCounts: vi.fn(),
}));

vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: () => {
    const chain: Record<string, unknown> = {};
    chain.use = () => chain;
    chain.get = (fn: unknown) => fn;
    return chain;
  },
}));
vi.mock('@bike4mind/server-utils/dataLakes/index', () => ({
  adminBypassLakeIds: vi.fn(async () => []),
  resolveAccessibleLakes: mockResolveAccessibleLakes,
  queryDataLakeTagCounts: mockQueryDataLakeTagCounts,
  queryScopedDataLakeTagCounts: mockQueryScopedDataLakeTagCounts,
}));

vi.mock('@server/dataLakes/resolvePanelLakes', () => ({ resolvePanelLakes: mockResolvePanelLakes }));
vi.mock('@bike4mind/database/models/ai/DataLakeModel', () => ({ dataLakeRepository: {} }));
vi.mock('@bike4mind/database/models/ai/DataLakeAccessGrantModel', () => ({ dataLakeAccessGrantRepository: {} }));
vi.mock('@bike4mind/database/models/infra/ops/AdminSettingsModel', () => ({ adminSettingsRepository: {} }));

import handler from '@pages/api/data-lakes/tag-counts';

type RouteHandler = (req: unknown, res: unknown) => Promise<unknown>;
const route = handler as unknown as RouteHandler;

const LAKES = [
  { id: 'lake1', datalakeTag: 'datalake:lake1' },
  { id: 'lake2', datalakeTag: 'datalake:lake2' },
];

const call = async (query: Record<string, unknown>) => {
  const req = { query, user: { id: 'u1' } };
  const json = vi.fn();
  await route(req, { json });
  return { req, json };
};

beforeEach(() => {
  vi.clearAllMocks();
  mockResolveAccessibleLakes.mockResolvedValue(LAKES);
  mockResolvePanelLakes.mockResolvedValue([LAKES[0]]);
  mockQueryDataLakeTagCounts.mockResolvedValue({ tagCounts: [], totalLakeFileCount: 0 });
  mockQueryScopedDataLakeTagCounts.mockResolvedValue({ tagCounts: [{ tag: 'docs:alpha', count: 1 }] });
});

describe('GET /api/data-lakes/tag-counts', () => {
  it('serves the all-lakes payload when no lakeId is given', async () => {
    const { req, json } = await call({});

    expect(mockQueryDataLakeTagCounts).toHaveBeenCalledWith(req, LAKES);
    expect(mockQueryScopedDataLakeTagCounts).not.toHaveBeenCalled();
    expect(json).toHaveBeenCalledWith({ tagCounts: [], totalLakeFileCount: 0 });
  });

  it('scopes to a single lakeId against the server-resolved lakes', async () => {
    const { req, json } = await call({ lakeId: 'lake1' });

    expect(mockQueryScopedDataLakeTagCounts).toHaveBeenCalledWith(req, [LAKES[0]]);
    expect(mockQueryDataLakeTagCounts).not.toHaveBeenCalled();
    expect(json).toHaveBeenCalledWith({ tagCounts: [{ tag: 'docs:alpha', count: 1 }] });
  });

  it('accepts a repeated lakeId', async () => {
    const { req } = await call({ lakeId: ['lake1', 'lake2'] });

    expect(mockQueryScopedDataLakeTagCounts).toHaveBeenCalledWith(req, LAKES);
  });

  it('stays scoped (to nothing) for an empty or malformed lakeId rather than widening to every lake', async () => {
    const { req } = await call({ lakeId: ['', { nested: 'x' }] });

    expect(mockQueryScopedDataLakeTagCounts).toHaveBeenCalledWith(req, []);
    expect(mockQueryDataLakeTagCounts).not.toHaveBeenCalled();
  });

  it('drops an id the caller cannot reach, so a forged lakeId selects nothing', async () => {
    const { req } = await call({ lakeId: ['lake1', 'someone-elses-lake'] });

    expect(mockQueryScopedDataLakeTagCounts).toHaveBeenCalledWith(req, [LAKES[0]]);
  });
});

describe('GET /api/data-lakes/tag-counts?scope=panel', () => {
  it('counts over the panel set, not everything the caller may read', async () => {
    const { req } = await call({ scope: 'panel' });

    expect(mockQueryDataLakeTagCounts).toHaveBeenCalledWith(req, [LAKES[0]]);
    expect(mockResolveAccessibleLakes).not.toHaveBeenCalled();
  });

  it('keeps lakeId a subset check of the panel set', async () => {
    const { req } = await call({ scope: 'panel', lakeId: ['lake1', 'lake2'] });

    expect(mockQueryScopedDataLakeTagCounts).toHaveBeenCalledWith(req, [LAKES[0]]);
  });

  it('refuses a scope other than panel', async () => {
    await expect(call({ scope: 'all' })).rejects.toThrow('scope must be "panel"');
  });
});
