// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const PAIR = {
  name: 'secopsTriageQueue',
  visibilityTimeout: '8 minutes',
  label: 'scan-findings',
  displayName: 'Scan findings',
  application: 'Example',
};
const QUEUE_URL = 'https://sqs.example/secopsTriageQueue';

type GeneratedModule = typeof import('../premium-generated/infraResources.generated');

// sst's Resource throws on a key the Lambda does not link; reproduce that.
const linked = (links: Record<string, unknown>) =>
  new Proxy(links, {
    get(target, key) {
      if (typeof key === 'string' && !(key in target)) throw new Error(`"${key}" is not linked`);
      return Reflect.get(target, key);
    },
  });

async function load(queues: unknown[], links: Record<string, unknown>) {
  const actual = await vi.importActual<GeneratedModule>('../premium-generated/infraResources.generated');
  vi.doMock('sst', () => ({ Resource: linked(links) }));
  vi.doMock('../premium-generated/infraResources.generated', () => ({
    contributedInfraResources: { secrets: [], rotations: [], queues },
    coreResourceNames: actual.coreResourceNames,
    coreEnvNames: actual.coreEnvNames,
    coreDlqLabels: actual.coreDlqLabels,
  }));
  return import('./scanFindingsQueue');
}

describe('scanFindingsQueueUrl', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.doMock('@bike4mind/observability', () => ({ Logger: { warn: vi.fn() } }));
  });

  afterEach(() => {
    vi.doUnmock('sst');
    vi.doUnmock('../premium-generated/infraResources.generated');
  });

  it('is undefined when no package contributes the pair', async () => {
    const { scanFindingsQueueUrl } = await load([], { sourceQueueUrls: {} });
    expect(scanFindingsQueueUrl()).toBeUndefined();
  });

  it('is undefined in a Lambda that links neither the queue nor the URL map', async () => {
    const { scanFindingsQueueUrl } = await load([], {});
    expect(scanFindingsQueueUrl()).toBeUndefined();
  });

  it('reads a contributed pair from the sourceQueueUrls map', async () => {
    const { scanFindingsQueueUrl } = await load([PAIR], { sourceQueueUrls: { secopsTriageQueue: QUEUE_URL } });
    expect(scanFindingsQueueUrl()).toBe(QUEUE_URL);
  });

  it('prefers the queue a Lambda links directly', async () => {
    const { scanFindingsQueueUrl } = await load([PAIR], { secopsTriageQueue: { url: QUEUE_URL } });
    expect(scanFindingsQueueUrl()).toBe(QUEUE_URL);
  });

  it('throws when the pair is registered but its URL is not linked', async () => {
    const { scanFindingsQueueUrl } = await load([PAIR], { sourceQueueUrls: {} });
    expect(() => scanFindingsQueueUrl()).toThrow('Missing source queue URL');
  });
});
