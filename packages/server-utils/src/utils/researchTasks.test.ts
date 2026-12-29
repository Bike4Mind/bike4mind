import { beforeEach, describe, expect, it, vi } from 'vitest';

const { sendToQueueMock, sendToClientMock, getSourceQueueUrlMock } = vi.hoisted(() => ({
  sendToQueueMock: vi.fn(),
  sendToClientMock: vi.fn(),
  getSourceQueueUrlMock: vi.fn(),
}));

vi.mock('./sqs', () => ({ sendToQueue: sendToQueueMock }));
vi.mock('../websocket/utils', () => ({ sendToClient: sendToClientMock }));
// Enqueue reads the directly linked queue resource (hosted and self-host alike); the sourceQueueUrls
// registry is only linked on the web function, so it must never be consulted.
vi.mock('./dlqRegistry', () => ({ getSourceQueueUrl: getSourceQueueUrlMock }));
vi.mock('sst', () => ({
  Resource: {
    researchEngineQueue: { url: 'http://sqs:9324/000000000000/researchEngineQueue' },
    websocket: { managementEndpoint: 'ws' },
  },
}));

const { researchTaskJobs, researchTaskJobsBilledTo, researchTaskJobsStartedFrom } = await import('./researchTasks');
const QUEUE = 'http://sqs:9324/000000000000/researchEngineQueue';

describe('researchTaskJobs enqueue', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sendToQueueMock.mockResolvedValue('msg-1');
  });

  it('process() resolves the research queue from the linked resource and enqueues', async () => {
    await expect(researchTaskJobs.process('r1', 'u1')).resolves.toBeUndefined();
    expect(getSourceQueueUrlMock).not.toHaveBeenCalled();
    expect(sendToQueueMock).toHaveBeenCalledWith(QUEUE, { action: 'process', payload: { id: 'r1', userId: 'u1' } });
  });

  it.each([
    ['the client it was started from', { client: 'desktop' }, { startedBy: { client: 'desktop' } }],
    ['an unknown client', {}, { startedBy: {} }],
    ['no starter for an impersonated session', { client: 'web', impersonated: true }, {}],
  ] as const)('process() for a started task carries %s', async (_label, origin, extra) => {
    await researchTaskJobsStartedFrom(origin).process('r1', 'u1');
    expect(sendToQueueMock.mock.calls[0][1]).toStrictEqual({
      action: 'process',
      payload: { id: 'r1', userId: 'u1', ...extra },
    });
  });

  it.each([['org-2'], [null]])('carries the payer %s on the first job and every follow-up', async payer => {
    await researchTaskJobsStartedFrom({ client: 'web' }, payer).process('r1', 'u1');
    await researchTaskJobsBilledTo(payer).processDiscoveredLinks('r1', 'u1');
    await researchTaskJobsBilledTo(payer).downloadRelevantLinks('r1', 'u1');
    await researchTaskJobsBilledTo(payer).deepResearchIntoQuest({
      questId: 'q1',
      sessionId: 's1',
      userId: 'u1',
      topic: 'topic',
    });
    for (const [, message] of sendToQueueMock.mock.calls) {
      expect(message.payload).toMatchObject({ billingOrganizationId: payer });
    }
    expect(sendToQueueMock).toHaveBeenCalledTimes(4);
  });

  it('processDiscoveredLinks() enqueues to the research queue', async () => {
    await researchTaskJobs.processDiscoveredLinks('r1', 'u1');
    expect(sendToQueueMock).toHaveBeenCalledWith(QUEUE, {
      action: 'processDiscoveredLinks',
      payload: { id: 'r1', userId: 'u1' },
    });
  });

  it('downloadRelevantLinks() enqueues to the research queue', async () => {
    await researchTaskJobs.downloadRelevantLinks('r1', 'u1');
    expect(sendToQueueMock).toHaveBeenCalledWith(QUEUE, {
      action: 'downloadRelevantLinks',
      payload: { id: 'r1', userId: 'u1' },
    });
  });

  it('deepResearchIntoQuest() enqueues the job under its own action', async () => {
    const job = { questId: 'q1', sessionId: 's1', userId: 'u1', topic: 'topic' };
    await researchTaskJobs.deepResearchIntoQuest(job);
    expect(sendToQueueMock).toHaveBeenCalledWith(QUEUE, { action: 'deepResearchIntoQuest', payload: job });
  });
});
