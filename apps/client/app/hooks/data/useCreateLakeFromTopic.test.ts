import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import axios from 'axios';
import { createElement, type ReactNode } from 'react';
import { act, renderHook } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const { apiPost, toastSuccess } = vi.hoisted(() => ({ apiPost: vi.fn(), toastSuccess: vi.fn() }));
vi.mock('sonner', () => ({ toast: { success: toastSuccess, error: vi.fn() } }));
vi.mock('@client/app/contexts/ApiContext', () => ({ api: { post: apiPost, put: vi.fn(), delete: vi.fn() } }));

import { useDataLakeWizardStore } from '@client/app/stores/useDataLakeWizardStore';
import type { LakeTopicTemplateId } from '@client/app/components/datalake/lakeTopicTemplates';
import { dataLakeKeys } from '@client/app/hooks/data/dataLakeKeys';
import { runTopicCreate, TOPIC_STEP_FAILURE, useCreateLakeFromTopic } from './useCreateLakeFromTopic';

const LAKE = '/api/data-lakes';
const LIFECYCLE = `${LAKE}/lake-1/lifecycle`;
const CONFIGS = `${LAKE}/lake-1/research/configs`;
const RUNS = `${LAKE}/lake-1/research/runs`;

const refusal = (message: string) => {
  const err = new axios.AxiosError('boom');
  err.response = { status: 400, data: { error: message } } as never;
  return err;
};

/** Answers each route the way the server does; `fail` makes one route refuse once. */
const routeResponses = (fail?: string) => {
  let failed = false;
  apiPost.mockImplementation(async (url: string) => {
    if (url === fail && !failed) {
      failed = true;
      throw refusal('Server said no.');
    }
    if (url === LAKE) return { data: { id: 'lake-1', status: 'draft', slug: 'ai-lab-releases' } };
    if (url === LIFECYCLE) return { data: { id: 'lake-1', status: 'active' } };
    if (url === CONFIGS) return { data: { data: { id: 'config-1', name: 'AI lab releases' } } };
    if (url === RUNS) return { data: { data: { id: 'run-1' } } };
    throw new Error(`unexpected ${url}`);
  });
};

const seed = (templateId: LakeTopicTemplateId, goLive: boolean) => {
  const store = useDataLakeWizardStore.getState();
  store.openWizard();
  store.setCreateSource('topic');
  store.applyTopicTemplate(templateId);
  store.setConfig({ name: 'AI lab releases', tagPrefix: 'ai-lab-releases:' });
  store.setTopic({ goLive });
};

const postedUrls = () => apiPost.mock.calls.map(call => call[0]);

describe('runTopicCreate', () => {
  beforeEach(() => {
    apiPost.mockReset();
  });

  afterEach(() => {
    useDataLakeWizardStore.getState().resetWizard();
  });

  it('creates, goes live, saves the research config and starts the first run, in that order', async () => {
    routeResponses();
    seed('aiLabReleases', true);

    await runTopicCreate();

    expect(postedUrls()).toEqual([LAKE, LIFECYCLE, CONFIGS, RUNS]);
    expect(apiPost.mock.calls[1][1]).toEqual({ action: 'promote' });
    expect(apiPost.mock.calls[0][1]).toMatchObject({ name: 'AI lab releases', origin: 'curated' });
    expect(apiPost.mock.calls[2][1]).toMatchObject({
      source: 'search',
      cadence: 'daily',
      trustedDomains: expect.arrayContaining(['openai.com']),
      maxProposals: 10,
      costCeilingMicroUsd: 250_000,
    });
    expect(apiPost.mock.calls[3][1]).toEqual({ configId: 'config-1' });
    expect(useDataLakeWizardStore.getState().topicProgress).toMatchObject({
      status: 'complete',
      lakeId: 'lake-1',
      lakeSlug: 'ai-lab-releases',
      lakeStatus: 'active',
      configId: 'config-1',
      runStarted: true,
    });
  });

  it('posts source feed with the feed address for a feed topic', async () => {
    routeResponses();
    seed('aiLabReleases', true);
    useDataLakeWizardStore.getState().setTopic({ source: 'feed', feedUrl: ' https://example.com/feed.xml ' });

    await runTopicCreate();

    expect(apiPost.mock.calls[2][1]).toMatchObject({
      source: 'feed',
      feedUrl: 'https://example.com/feed.xml',
      query: expect.any(String),
    });
  });

  it('skips the promote when the lake stays a draft', async () => {
    routeResponses();
    seed('aiLabReleases', false);

    await runTopicCreate();

    expect(postedUrls()).toEqual([LAKE, CONFIGS, RUNS]);
    expect(useDataLakeWizardStore.getState().topicProgress.lakeStatus).toBe('draft');
  });

  it('keeps the lake when the config save fails, and the retry resumes there without a second lake', async () => {
    routeResponses(CONFIGS);
    seed('aiLabReleases', true);

    await expect(runTopicCreate()).rejects.toBeDefined();

    const failed = useDataLakeWizardStore.getState().topicProgress;
    expect(failed).toMatchObject({ status: 'error', failedStep: 'config', lakeId: 'lake-1', lakeStatus: 'active' });
    expect(failed.errorMessage).toBe(`${TOPIC_STEP_FAILURE.config} Server said no.`);
    expect(postedUrls()).toEqual([LAKE, LIFECYCLE, CONFIGS]);
    // Nothing archives or deletes the lake on a failure.
    expect(postedUrls()).not.toContain(`${LAKE}/lake-1`);

    apiPost.mockClear();
    await runTopicCreate();

    expect(postedUrls()).toEqual([CONFIGS, RUNS]);
    expect(useDataLakeWizardStore.getState().topicProgress).toMatchObject({
      status: 'complete',
      failedStep: undefined,
      errorMessage: undefined,
    });
  });

  it('resumes at the run when only the run failed', async () => {
    routeResponses(RUNS);
    seed('aiLabReleases', false);

    await expect(runTopicCreate()).rejects.toBeDefined();
    expect(useDataLakeWizardStore.getState().topicProgress.failedStep).toBe('run');

    apiPost.mockClear();
    await runTopicCreate();
    expect(postedUrls()).toEqual([RUNS]);
  });

  it('names the create step when the lake itself is refused', async () => {
    routeResponses(LAKE);
    seed('aiLabReleases', true);

    await expect(runTopicCreate()).rejects.toBeDefined();
    expect(useDataLakeWizardStore.getState().topicProgress).toMatchObject({
      status: 'error',
      failedStep: 'create',
    });
    expect(useDataLakeWizardStore.getState().topicProgress.lakeId).toBeUndefined();
  });

  it('creates only the lake for Start empty', async () => {
    routeResponses();
    seed('startEmpty', false);

    await runTopicCreate();

    expect(postedUrls()).toEqual([LAKE]);
    expect(useDataLakeWizardStore.getState().topicProgress.status).toBe('complete');
  });

  it("drops a stale run's writes after the session was reset", async () => {
    let release!: () => void;
    routeResponses();
    const respond = apiPost.getMockImplementation()!;
    apiPost.mockImplementation((url: string) =>
      url === LAKE
        ? new Promise(resolve => {
            release = () => resolve(respond(url));
          })
        : respond(url)
    );
    seed('aiLabReleases', false);

    const stale = runTopicCreate();
    await vi.waitFor(() => expect(apiPost).toHaveBeenCalled());
    useDataLakeWizardStore.getState().resetWizard();
    const fresh = useDataLakeWizardStore.getState().topicProgress;
    release();
    await stale.catch(() => undefined);

    expect(useDataLakeWizardStore.getState().topicProgress).toEqual(fresh);
    expect(useDataLakeWizardStore.getState().topicProgress.lakeId).toBeUndefined();
  });

  it('returns the trimmed lake name and id', async () => {
    routeResponses();
    seed('aiLabReleases', false);
    useDataLakeWizardStore.getState().setConfig({ name: '  AI lab releases  ' });
    await expect(runTopicCreate()).resolves.toEqual({ lakeId: 'lake-1', name: 'AI lab releases' });
  });

  it('reports the go-live failure and retries from go-live', async () => {
    routeResponses(LIFECYCLE);
    seed('aiLabReleases', true);

    await expect(runTopicCreate()).rejects.toBeDefined();
    expect(useDataLakeWizardStore.getState().topicProgress).toMatchObject({
      status: 'error',
      failedStep: 'goLive',
      lakeId: 'lake-1',
      errorMessage: `${TOPIC_STEP_FAILURE.goLive} Server said no.`,
    });

    apiPost.mockClear();
    await runTopicCreate();
    expect(postedUrls()).toEqual([LIFECYCLE, CONFIGS, RUNS]);
  });

  it('names the config step when a retry is offline after a config failure', async () => {
    routeResponses(CONFIGS);
    seed('aiLabReleases', true);
    await expect(runTopicCreate()).rejects.toBeDefined();

    const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    try {
      apiPost.mockClear();
      await expect(runTopicCreate()).rejects.toBeDefined();
    } finally {
      online.mockRestore();
    }
    expect(postedUrls()).toEqual([]);
    expect(useDataLakeWizardStore.getState().topicProgress).toMatchObject({
      status: 'error',
      failedStep: 'config',
    });
    expect(useDataLakeWizardStore.getState().topicProgress.errorMessage).toContain(TOPIC_STEP_FAILURE.config);
  });
});

describe('useCreateLakeFromTopic callbacks', () => {
  const wrapper = (client: QueryClient) =>
    function Wrapper({ children }: { children: ReactNode }) {
      return createElement(QueryClientProvider, { client }, children);
    };

  beforeEach(() => {
    apiPost.mockReset();
    toastSuccess.mockClear();
  });

  afterEach(() => {
    useDataLakeWizardStore.getState().resetWizard();
  });

  it('toasts the result name, not whatever the store holds afterwards', async () => {
    routeResponses();
    seed('aiLabReleases', false);
    const client = new QueryClient();
    const { result } = renderHook(() => useCreateLakeFromTopic(), { wrapper: wrapper(client) });

    await act(async () => {
      const pending = result.current.mutateAsync();
      await vi.waitFor(() => expect(apiPost).toHaveBeenCalled());
      useDataLakeWizardStore.getState().setConfig({ name: '' });
      await pending;
    });

    expect(toastSuccess).toHaveBeenCalledWith('Data lake "AI lab releases" created');
  });

  it('still refreshes the lake list after a partial failure', async () => {
    routeResponses(CONFIGS);
    seed('aiLabReleases', true);
    const client = new QueryClient();
    const invalidate = vi.spyOn(client, 'invalidateQueries');
    const { result } = renderHook(() => useCreateLakeFromTopic(), { wrapper: wrapper(client) });

    await act(async () => {
      await result.current.mutateAsync().catch(() => undefined);
    });

    expect(invalidate).toHaveBeenCalledWith({ queryKey: dataLakeKeys.list });
  });
});
