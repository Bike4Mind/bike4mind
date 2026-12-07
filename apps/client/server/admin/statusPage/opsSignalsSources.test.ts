import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  selfHost: false,
  ecsSend: vi.fn(),
  cwSend: vi.fn(),
  getQueueAttributes: vi.fn(),
  registry: [] as { label: string; displayName: string; application: string; sourceQueue?: string }[],
  ecsServices: undefined as string | undefined,
}));

vi.mock('@aws-sdk/client-ecs', () => ({
  ECSClient: class {
    send = m.ecsSend;
  },
  DescribeServicesCommand: class {
    constructor(public input: unknown) {}
  },
}));
vi.mock('@aws-sdk/client-cloudwatch', () => ({
  CloudWatchClient: class {
    send = m.cwSend;
  },
  GetMetricDataCommand: class {
    constructor(public input: unknown) {}
  },
}));
vi.mock('@bike4mind/database', () => ({ INTEGRATION_HEALTH_INTEGRATIONS: [] }));
vi.mock('@bike4mind/server-utils/security/incidentSignals', () => ({ getAlarms: vi.fn() }));
vi.mock('@bike4mind/server-utils/security/resolveStage', () => ({ resolveStage: () => 'test' }));
vi.mock('@bike4mind/server-utils/services/integrationCircuitBreaker', () => ({ getStatus: vi.fn() }));
vi.mock('@bike4mind/server-utils/services/mcpCircuitBreakers', () => ({
  getAllBreakerStates: () => ({}),
  flushBreakerMetrics: vi.fn(),
}));
vi.mock('@bike4mind/server-utils/utils/dlqRegistry', () => ({
  getDlqRegistry: () => m.registry,
  getDlqUrl: (label: string) => `https://sqs.local/1/${label}-dlq`,
  getSourceQueueUrl: (name: string) => `https://sqs.local/1/${name}`,
}));
vi.mock('@bike4mind/server-utils/utils/sqs', () => ({ getQueueAttributes: m.getQueueAttributes }));
vi.mock('@bike4mind/server-utils/utils/trustedClientIpHeaders', () => ({ isSelfHost: () => m.selfHost }));
vi.mock('sst', () => ({
  Resource: {
    get statusEcsServices() {
      return { list: m.ecsServices };
    },
  },
}));

import { parseEcsTargets, readEcsServices, readQueueSignals } from './opsSignalsSources';

beforeEach(() => {
  m.selfHost = false;
  m.ecsSend.mockReset();
  m.cwSend.mockReset().mockResolvedValue({ MetricDataResults: [] });
  m.getQueueAttributes.mockReset();
  m.registry = [];
  m.ecsServices = undefined;
});

describe('parseEcsTargets', () => {
  it('keeps only well-formed targets', () => {
    expect(parseEcsTargets(undefined)).toEqual([]);
    expect(parseEcsTargets('not json')).toEqual([]);
    expect(parseEcsTargets('{"label":"x"}')).toEqual([]);
    expect(
      parseEcsTargets(
        JSON.stringify([
          { label: 'ok', cluster: 'c', service: 's' },
          { label: 'no-cluster', cluster: '', service: 's' },
          { label: 'no-service', cluster: 'c', service: '' },
          null,
        ])
      )
    ).toEqual([{ label: 'ok', cluster: 'c', service: 's' }]);
  });
});

describe('readQueueSignals', () => {
  it('is not configured on self-host', async () => {
    m.selfHost = true;
    expect(await readQueueSignals()).toEqual({ items: [], notConfigured: true });
  });

  it('sorts by dead letters and reports the queues it could not read', async () => {
    m.registry = [
      { label: 'a', displayName: 'A', application: 'App' },
      { label: 'b', displayName: 'B', application: 'App', sourceQueue: 'b-src' },
      { label: 'c', displayName: 'C', application: 'App' },
    ];
    m.getQueueAttributes.mockImplementation(async (url: string) => {
      if (url.endsWith('/a-dlq')) return { approximateMessageCount: 1 };
      if (url.endsWith('/b-dlq')) return { approximateMessageCount: 5 };
      throw new Error('denied');
    });
    m.cwSend.mockResolvedValue({ MetricDataResults: [{ Id: 'q0', Values: [120, 60] }] });

    const section = await readQueueSignals();

    expect(section.items.map(row => [row.label, row.deadLetters, row.oldestAgeSec])).toEqual([
      ['b', 5, 120],
      ['a', 1, null],
      ['c', null, null],
    ]);
    expect(section.error).toBe('1 of 3 dead-letter queues could not be read');
  });
});

describe('readEcsServices', () => {
  it('is not configured without targets', async () => {
    expect(await readEcsServices()).toEqual({ items: [], notConfigured: true });
  });

  it('marks a service missing from the reply', async () => {
    m.ecsServices = JSON.stringify([
      { label: 'chat', cluster: 'c', service: 'chat-svc' },
      { label: 'fanout', cluster: 'c', service: 'fanout-svc' },
    ]);
    m.ecsSend.mockResolvedValue({
      services: [
        {
          serviceName: 'chat-svc',
          runningCount: 1,
          desiredCount: 2,
          pendingCount: 1,
          deployments: [{ status: 'PRIMARY', rolloutState: 'IN_PROGRESS' }],
        },
      ],
    });

    expect((await readEcsServices()).items).toEqual([
      { label: 'chat', running: 1, desired: 2, pending: 1, rolloutState: 'IN_PROGRESS' },
      { label: 'fanout', running: null, desired: null, pending: null, rolloutState: null, missing: true },
    ]);
  });
});
