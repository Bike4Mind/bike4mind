import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Logger } from '@bike4mind/observability';
import type { SecopsTriageConfig } from '@bike4mind/common';
import type { GitHubIssue, GitHubService } from '@bike4mind/server-utils/services/githubService';
import { createSecopsTriageService, type SecopsTriagePayload } from './secopsTriageService';

const config: SecopsTriageConfig = {
  enabled: true,
  githubRepo: 'test-org/test-repo',
  severityThreshold: 'high',
  severityToPriority: { critical: 'P0', high: 'P1' },
  maxIssuesPerScan: 20,
  llmEnrichment: false,
  dryRun: false,
};
const payload: SecopsTriagePayload = {
  stage: 'dev',
  findings: [{ id: 'finding-a', title: 'Finding A', severity: 'high', instances: [] }],
};
const fingerprint = createHash('sha1').update('secops-owasp-zap:finding-a:dev').digest('hex');
const existingIssue = {
  number: 2,
  title: 'Finding A',
  body: `<!-- secops-fingerprint: ${fingerprint} -->`,
  state: 'open',
} as GitHubIssue;

describe('SecOps invocation read preflight', () => {
  const github = {
    listIssues: vi.fn<GitHubService['listIssues']>(),
    createIssue: vi.fn(),
    addIssueComment: vi.fn(),
    closeIssue: vi.fn(),
    reopenIssue: vi.fn(),
  };
  const githubService = github as unknown as GitHubService;
  const logger = new Logger({ metadata: {} });

  beforeEach(() => {
    vi.clearAllMocks();
    github.listIssues.mockReset().mockResolvedValue([]);
    github.createIssue
      .mockReset()
      .mockResolvedValue({ number: 1, html_url: 'https://github.com/test-org/test-repo/issues/1' });
    github.addIssueComment.mockResolvedValue(undefined);
  });

  it('completes the bounded issue listing before returning a plan and performs no business writes', async () => {
    github.listIssues.mockResolvedValueOnce([existingIssue]).mockResolvedValueOnce([]);
    const service = createSecopsTriageService(logger);
    const prepared = await service.prepareRun(payload, githubService, config);
    expect(prepared.enrichmentEnabled).toBe(false);
    expect(github.listIssues.mock.calls.map(([, options]) => options?.page)).toEqual([1, 2]);
    expect(github.createIssue).not.toHaveBeenCalled();
    expect(github.addIssueComment).not.toHaveBeenCalled();
    expect(github.closeIssue).not.toHaveBeenCalled();
    expect(github.reopenIssue).not.toHaveBeenCalled();
    await prepared.run();
    expect(github.listIssues).toHaveBeenCalledTimes(2);
    expect(github.addIssueComment).toHaveBeenCalledOnce();
  });

  it('propagates a first-page read failure and prepares afresh on retry', async () => {
    github.listIssues.mockRejectedValueOnce(new Error('temporary issue-list failure'));
    const service = createSecopsTriageService(logger);
    await expect(service.prepareRun(payload, githubService, config)).rejects.toThrow('temporary issue-list failure');
    expect(github.createIssue).not.toHaveBeenCalled();
    const prepared = await service.prepareRun(payload, githubService, config);
    await prepared.run();
    expect(github.listIssues.mock.calls.map(([, options]) => options?.page)).toEqual([1, 1]);
    expect(github.createIssue).toHaveBeenCalledOnce();
  });

  it('never processes a partial snapshot after a later page fails', async () => {
    github.listIssues.mockResolvedValueOnce([existingIssue]).mockRejectedValueOnce(new Error('page two failed'));
    const service = createSecopsTriageService(logger);
    await expect(service.prepareRun(payload, githubService, config)).rejects.toThrow('page two failed');
    expect(github.addIssueComment).not.toHaveBeenCalled();
    expect(github.createIssue).not.toHaveBeenCalled();
    const prepared = await service.prepareRun(payload, githubService, config);
    await prepared.run();
    expect(github.listIssues.mock.calls.map(([, options]) => options?.page)).toEqual([1, 2, 1]);
    expect(github.createIssue).toHaveBeenCalledOnce();
    expect(github.addIssueComment).not.toHaveBeenCalled();
  });

  it('allows only one consumer of a prepared invocation, including simultaneous calls', async () => {
    const service = createSecopsTriageService(logger);
    const prepared = await service.prepareRun(payload, githubService, config);
    const results = await Promise.allSettled([prepared.run(), prepared.run()]);
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter(result => result.status === 'rejected')).toHaveLength(1);
    expect(github.createIssue).toHaveBeenCalledOnce();
    await expect(prepared.run()).rejects.toThrow('already consumed');
  });

  it('does not make an invocation reusable after an uncertain business-write failure', async () => {
    github.createIssue.mockRejectedValueOnce(new Error('write response lost'));
    const service = createSecopsTriageService(logger);
    const prepared = await service.prepareRun(payload, githubService, config);
    await expect(prepared.run()).rejects.toThrow('write response lost');
    await expect(prepared.run()).rejects.toThrow('already consumed');
    expect(github.createIssue).toHaveBeenCalledOnce();
  });

  it('keeps independently prepared snapshots separate on the same service instance', async () => {
    github.listIssues.mockResolvedValueOnce([existingIssue]).mockResolvedValueOnce([]).mockResolvedValueOnce([]);
    const service = createSecopsTriageService(logger);
    const first = await service.prepareRun(payload, githubService, config);
    const second = await service.prepareRun(payload, githubService, config);
    await first.run();
    await second.run();
    expect(github.listIssues).toHaveBeenCalledTimes(3);
    expect(github.addIssueComment).toHaveBeenCalledOnce();
    expect(github.createIssue).toHaveBeenCalledOnce();
  });

  it('preserves fresh-per-call snapshots for the existing run API', async () => {
    github.listIssues.mockResolvedValueOnce([existingIssue]).mockResolvedValueOnce([]).mockResolvedValueOnce([]);
    const service = createSecopsTriageService(logger);
    await service.run(payload, githubService, config);
    await service.run(payload, githubService, config);
    expect(github.listIssues).toHaveBeenCalledTimes(3);
    expect(github.addIssueComment).toHaveBeenCalledOnce();
    expect(github.createIssue).toHaveBeenCalledOnce();
  });
});
