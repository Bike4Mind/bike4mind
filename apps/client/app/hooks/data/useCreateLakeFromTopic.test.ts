import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import axios from 'axios';

const { apiPost } = vi.hoisted(() => ({ apiPost: vi.fn() }));
vi.mock('@client/app/contexts/ApiContext', () => ({ api: { post: apiPost, put: vi.fn(), delete: vi.fn() } }));

import { useDataLakeWizardStore } from '@client/app/stores/useDataLakeWizardStore';
import type { LakeTopicTemplateId } from '@client/app/components/datalake/lakeTopicTemplates';
import { runTopicCreate, TOPIC_STEP_FAILURE } from './useCreateLakeFromTopic';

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
      lakeStatus: 'active',
      configId: 'config-1',
      runStarted: true,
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
});
