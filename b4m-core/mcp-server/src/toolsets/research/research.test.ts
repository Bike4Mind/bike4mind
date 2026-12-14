import { describe, expect, it } from 'vitest';
import { parseJob } from '../../jobs/registry';
import { researchRunJob } from '../../jobs/researchRun';
import { connectClient, json, makeCtx, mockTransport, resultText } from '../../testUtils';
import type { OperationName } from '../../transport/operations';
import type { TransportResponse } from '../../transport/types';

const LAKE = '64b7f0c2a1b2c3d4e5f60718';
const CONFIG = '74b7f0c2a1b2c3d4e5f60719';
const RUN = '84b7f0c2a1b2c3d4e5f6071a';
const routed = (routes: Partial<Record<OperationName, () => TransportResponse>>) =>
  mockTransport(async op => routes[op]?.() ?? json(500, {}));
const call = async (transport: ReturnType<typeof mockTransport>, name: string, args: Record<string, unknown>) =>
  (await connectClient(makeCtx({ transport }))).callTool({ name, arguments: args });
const run = (status: string) => ({
  id: RUN,
  status,
  levers: { query: 'q' },
  totals: { filtered_by_source: 1, below_relevance: 5 },
});

describe('research toolset', () => {
  it('lists reads with datalake:read and writes only with datalake:write', async () => {
    const names = async (scopes: string[]) =>
      (await (await connectClient(makeCtx({ scopes }))).listTools()).tools.map(t => t.name);
    const read = await names(['datalake:read']);
    expect(read).toEqual(
      expect.arrayContaining(['list_research_configs', 'get_research_run', 'list_research_proposals'])
    );
    expect(read).not.toContain('run_research');
    expect(await names(['datalake:write'])).toEqual(expect.arrayContaining(['run_research', 'undo_lake_change']));
  });

  it('run_research settles inline with largest_drop, else returns a research_run job', async () => {
    const done = routed({
      startDataLakeResearchRun: () => json(202, { data: run('queued') }),
      getDataLakeResearchRun: () => json(200, { data: run('completed') }),
    });
    const res = await call(done, 'run_research', { lake_id: LAKE, config_id: CONFIG });
    expect(done.call).toHaveBeenCalledWith('startDataLakeResearchRun', {
      params: { id: LAKE },
      body: { config_id: CONFIG },
    });
    expect(res.structuredContent).toMatchObject({
      status: 'done',
      result: { id: RUN, status: 'completed', largest_drop: { bucket: 'below_relevance', count: 5 } },
    });
    expect((res.structuredContent as { result: object }).result).not.toHaveProperty('levers');

    const slow = routed({
      startDataLakeResearchRun: () => json(202, { data: run('queued') }),
      getDataLakeResearchRun: () => json(200, { data: run('running') }),
    });
    const pending = await call(slow, 'run_research', { lake_id: LAKE, config_id: CONFIG, wait_seconds: 0 });
    expect(pending.structuredContent).toMatchObject({ status: 'pending', job: `research_run:${LAKE}.${RUN}` });
    expect(typeof parseJob(`research_run:${LAKE}.${RUN}`)).toBe('object');
    expect(typeof parseJob(`research_run:${LAKE}`)).toBe('string');
  });

  it('run_research reports one-at-a-time and credit refusals', async () => {
    const busy = routed({ startDataLakeResearchRun: () => json(409, { error: 'A run is already in progress' }) });
    expect(resultText(await call(busy, 'run_research', { lake_id: LAKE, config_id: CONFIG }))).toMatch(/already/);
    const broke = routed({ startDataLakeResearchRun: () => json(402, { errorCode: 'insufficient_credits' }) });
    expect(resultText(await call(broke, 'run_research', { lake_id: LAKE, config_id: CONFIG }))).toMatch(/credits/);
  });

  it('a research_run job cannot be stopped', async () => {
    await expect(researchRunJob.stop(`${LAKE}.${RUN}`, makeCtx(), new AbortController().signal)).rejects.toThrow(
      /cannot be stopped/
    );
  });

  it('get_research_run includes the levers', async () => {
    const res = await call(
      routed({ getDataLakeResearchRun: () => json(200, { data: run('completed') }) }),
      'get_research_run',
      {
        lake_id: LAKE,
        run_id: RUN,
      }
    );
    expect(res.structuredContent).toMatchObject({ result: { levers: { query: 'q' } } });
  });

  it('list_research_proposals marks web text untrusted and cuts long excerpts', async () => {
    const transport = routed({
      listDataLakeProposals: () =>
        json(200, {
          data: [
            { id: 'p1', status: 'pending', title: 'T', source_url: 'u', excerpt: 'x'.repeat(500), provenance: {} },
          ],
          next_cursor: null,
        }),
    });
    const res = await call(transport, 'list_research_proposals', { lake_id: LAKE, status: 'pending' });
    const [p] = (res.structuredContent as { result: { proposals: { untrusted_excerpt: string }[] } }).result.proposals;
    expect(p).toMatchObject({ untrusted_title: 'T', untrusted_source_url: 'u' });
    expect(p.untrusted_excerpt).toHaveLength(403);
  });

  it('refuses an unusable domain before any call', async () => {
    const transport = mockTransport();
    const res = await call(transport, 'update_research_config', {
      lake_id: LAKE,
      config_id: CONFIG,
      blocked_domains: ['://'],
    });
    expect(resultText(res)).toMatch(/not a usable domain/);
    expect(transport.call).not.toHaveBeenCalled();
  });

  it('decide_research_proposal sends one decision and returns the admitted file', async () => {
    const transport = routed({
      decideDataLakeProposal: () =>
        json(200, { data: { id: 'p1', status: 'approved', provenance: {} }, file: { id: 'f1', file_name: 'a.md' } }),
    });
    const res = await call(transport, 'decide_research_proposal', {
      lake_id: LAKE,
      proposal_id: CONFIG,
      decision: 'approve',
    });
    expect(transport.call).toHaveBeenCalledWith('decideDataLakeProposal', {
      params: { id: LAKE, proposal_id: CONFIG },
      body: { decision: 'approve' },
    });
    expect(res.structuredContent).toMatchObject({ result: { file: { id: 'f1', untrusted_file_name: 'a.md' } } });
  });

  it('get_lake_config_history asks for file rows only when told', async () => {
    const transport = routed({
      getDataLakeConfigHistory: () => json(200, { data: { entries: [{}], truncated: true } }),
    });
    await call(transport, 'get_lake_config_history', { lake_id: LAKE, include_files: true });
    expect(transport.call).toHaveBeenCalledWith('getDataLakeConfigHistory', {
      params: { id: LAKE },
      query: { limit: 50, include: 'files' },
    });
  });
});
