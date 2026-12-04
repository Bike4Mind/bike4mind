import { CloudWatchClient, GetMetricDataCommand, type MetricDataQuery } from '@aws-sdk/client-cloudwatch';
import { DescribeServicesCommand, ECSClient, type Service } from '@aws-sdk/client-ecs';
import { INTEGRATION_HEALTH_INTEGRATIONS, type CircuitBreakerMode } from '@bike4mind/database';
import { getAlarms } from '@bike4mind/server-utils/security/incidentSignals';
import { resolveStage } from '@bike4mind/server-utils/security/resolveStage';
import { getStatus } from '@bike4mind/server-utils/services/integrationCircuitBreaker';
import { flushBreakerMetrics, getAllBreakerStates } from '@bike4mind/server-utils/services/mcpCircuitBreakers';
import { getDlqRegistry, getDlqUrl, getSourceQueueUrl } from '@bike4mind/server-utils/utils/dlqRegistry';
import { getQueueAttributes } from '@bike4mind/server-utils/utils/sqs';
import { isSelfHost } from '@bike4mind/server-utils/utils/trustedClientIpHeaders';
import { Resource } from 'sst';

/** One part of the ops signals view. `error` marks a partial read; `notConfigured` a source this deployment lacks. */
export type OpsSection<T> = { items: T[]; error?: string; notConfigured?: true };

export interface QueueSignal {
  label: string;
  displayName: string;
  application: string;
  /** False when this stage does not create the dead-letter queue. */
  deployed: boolean;
  /** Messages waiting in the dead-letter queue; null when unreadable or not deployed. */
  deadLetters: number | null;
  /** Age of the oldest message on the source queue, in seconds; null without a recent datapoint. */
  oldestAgeSec: number | null;
}

export interface EcsServiceSignal {
  label: string;
  running: number | null;
  desired: number | null;
  pending: number | null;
  rolloutState: string | null;
  missing?: true;
}

export type BreakerState = 'closed' | 'open' | 'half_open';

export interface BreakerSignal {
  name: string;
  /** integration: stored, shared by every server. instance: this server's in-memory MCP breakers. */
  scope: 'integration' | 'instance';
  state: BreakerState;
  mode: CircuitBreakerMode | null;
  detail: string | null;
}

export interface AlarmSignal {
  name: string;
  since: string;
}

export type AlarmSection = OpsSection<AlarmSignal> & { total: number | null };

const AGE_WINDOW_MS = 15 * 60_000;
// GetMetricData takes at most 500 queries per request.
const METRIC_QUERY_BATCH = 500;
const MAX_METRIC_PAGES = 5;

export const queueNameOf = (url: string): string | null => {
  try {
    return new URL(url).pathname.split('/').filter(Boolean).pop() ?? null;
  } catch {
    return null;
  }
};

// Stage-gated queues have no URL on stages that do not create them.
const tryUrl = (resolve: () => string): string | null => {
  try {
    return resolve();
  } catch {
    return null;
  }
};

/** Latest ApproximateAgeOfOldestMessage per queue name, in seconds. */
async function readOldestAges(queueNames: readonly string[]): Promise<Map<string, number>> {
  const ages = new Map<string, number>();
  const client = new CloudWatchClient({});
  const end = new Date();
  const start = new Date(end.getTime() - AGE_WINDOW_MS);
  for (let offset = 0; offset < queueNames.length; offset += METRIC_QUERY_BATCH) {
    const batch = queueNames.slice(offset, offset + METRIC_QUERY_BATCH);
    const queries: MetricDataQuery[] = batch.map((name, index) => ({
      Id: `q${index}`,
      ReturnData: true,
      MetricStat: {
        Metric: {
          Namespace: 'AWS/SQS',
          MetricName: 'ApproximateAgeOfOldestMessage',
          Dimensions: [{ Name: 'QueueName', Value: name }],
        },
        Period: 60,
        Stat: 'Maximum',
      },
    }));
    let NextToken: string | undefined;
    let pages = 0;
    do {
      if (++pages > MAX_METRIC_PAGES) throw new Error('GetMetricData returned too many pages');
      const page = await client.send(
        new GetMetricDataCommand({
          StartTime: start,
          EndTime: end,
          ScanBy: 'TimestampDescending',
          MetricDataQueries: queries,
          NextToken,
        })
      );
      for (const result of page.MetricDataResults ?? []) {
        const name = batch[Number(result.Id?.slice(1))];
        const value = result.Values?.[0];
        // Newest first, so the first value seen for a queue is its latest.
        if (name && typeof value === 'number' && !ages.has(name)) ages.set(name, value);
      }
      NextToken = page.NextToken;
    } while (NextToken);
  }
  return ages;
}

export async function readQueueSignals(): Promise<OpsSection<QueueSignal>> {
  if (isSelfHost()) return { items: [], notConfigured: true };
  const entries = getDlqRegistry().map(entry => {
    const sourceUrl = entry.sourceQueue ? tryUrl(() => getSourceQueueUrl(entry.sourceQueue!)) : null;
    return {
      entry,
      dlqUrl: tryUrl(() => getDlqUrl(entry.label)),
      sourceName: sourceUrl ? queueNameOf(sourceUrl) : null,
    };
  });
  const sourceNames = [...new Set(entries.flatMap(({ sourceName }) => (sourceName ? [sourceName] : [])))];
  const [depths, ages] = await Promise.all([
    Promise.allSettled(entries.map(({ dlqUrl }) => (dlqUrl ? getQueueAttributes(dlqUrl) : Promise.resolve(null)))),
    readOldestAges(sourceNames).then(
      value => ({ value }),
      () => ({ value: new Map<string, number>(), failed: true })
    ),
  ]);

  let unreadable = 0;
  const items = entries.map(({ entry, dlqUrl, sourceName }, index): QueueSignal => {
    const depth = depths[index];
    let deadLetters: number | null = null;
    if (depth.status === 'fulfilled') deadLetters = depth.value?.approximateMessageCount ?? null;
    else unreadable += 1;
    return {
      label: entry.label,
      displayName: entry.displayName,
      application: entry.application,
      deployed: dlqUrl !== null,
      deadLetters,
      oldestAgeSec: sourceName ? (ages.value.get(sourceName) ?? null) : null,
    };
  });
  items.sort(
    (a, b) => (b.deadLetters ?? -1) - (a.deadLetters ?? -1) || (b.oldestAgeSec ?? -1) - (a.oldestAgeSec ?? -1)
  );

  const errors = [
    ...(unreadable > 0 ? [`${unreadable} of ${entries.length} dead-letter queues could not be read`] : []),
    ...('failed' in ages ? ['Queue age could not be read'] : []),
  ];
  return errors.length > 0 ? { items, error: errors.join('; ') } : { items };
}

/** Set by infra/statusOpsSignals.ts: the ECS services the view reports, as `{ label, cluster, service }[]`. */
export const ECS_SERVICES_ENV = 'STATUS_ECS_SERVICES';

interface EcsTarget {
  label: string;
  cluster: string;
  service: string;
}

export function parseEcsTargets(raw: string | undefined): EcsTarget[] {
  if (!raw) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  return parsed.filter(
    (target): target is EcsTarget =>
      typeof target?.label === 'string' &&
      typeof target?.cluster === 'string' &&
      target.cluster !== '' &&
      typeof target?.service === 'string' &&
      target.service !== ''
  );
}

// DescribeServices takes at most 10 services per call.
const ECS_DESCRIBE_BATCH = 10;

export async function readEcsServices(): Promise<OpsSection<EcsServiceSignal>> {
  const targets = parseEcsTargets(process.env[ECS_SERVICES_ENV]);
  if (targets.length === 0) return { items: [], notConfigured: true };
  const client = new ECSClient({});
  const byCluster = new Map<string, string[]>();
  for (const { cluster, service } of targets) byCluster.set(cluster, [...(byCluster.get(cluster) ?? []), service]);

  const found = new Map<string, Service>();
  await Promise.all(
    [...byCluster].flatMap(([cluster, services]) =>
      Array.from({ length: Math.ceil(services.length / ECS_DESCRIBE_BATCH) }, async (_, index) => {
        const batch = services.slice(index * ECS_DESCRIBE_BATCH, (index + 1) * ECS_DESCRIBE_BATCH);
        const { services: described = [] } = await client.send(
          new DescribeServicesCommand({ cluster, services: batch })
        );
        for (const service of described) {
          if (service.serviceName) found.set(`${cluster}/${service.serviceName}`, service);
        }
      })
    )
  );

  return {
    items: targets.map(({ label, cluster, service }) => {
      const described = found.get(`${cluster}/${service}`);
      if (!described) {
        return { label, running: null, desired: null, pending: null, rolloutState: null, missing: true as const };
      }
      const primary = described.deployments?.find(deployment => deployment.status === 'PRIMARY');
      return {
        label,
        running: described.runningCount ?? 0,
        desired: described.desiredCount ?? 0,
        pending: described.pendingCount ?? 0,
        rolloutState: primary?.rolloutState ?? null,
      };
    }),
  };
}

const BREAKER_STATES = { CLOSED: 'closed', OPEN: 'open', HALF_OPEN: 'half_open' } as const;

export async function readBreakers(): Promise<OpsSection<BreakerSignal>> {
  const integrations = await Promise.all(
    INTEGRATION_HEALTH_INTEGRATIONS.map(async (name): Promise<BreakerSignal> => {
      const status = await getStatus(name);
      return {
        name,
        scope: 'integration',
        state: status.available ? 'closed' : 'open',
        mode: status.mode,
        detail: status.reason,
      };
    })
  );
  const instance = Object.entries(getAllBreakerStates()).map(([name, snapshot]): BreakerSignal => ({
    name,
    scope: 'instance',
    state: BREAKER_STATES[snapshot.state],
    mode: null,
    detail: snapshot.failureCount > 0 ? `${snapshot.failureCount} recent failures` : null,
  }));
  // Reading state can move an OPEN breaker to HALF_OPEN, which starts a transition metric.
  await flushBreakerMetrics();
  return { items: [...integrations, ...instance] };
}

function resolveAppName(): string {
  try {
    return Resource.App.name;
  } catch {
    return process.env.SST_APP || 'bike4mind';
  }
}

export async function readAlarms(): Promise<AlarmSection> {
  if (isSelfHost()) return { items: [], total: null, notConfigured: true };
  const alarms = await getAlarms(resolveAppName(), resolveStage());
  return { items: alarms.inAlarm, total: alarms.total, ...(alarms.error ? { error: alarms.error } : {}) };
}

export const OPS_SIGNAL_SOURCES = {
  queues: readQueueSignals,
  ecs: readEcsServices,
  breakers: readBreakers,
  alarms: readAlarms,
};

export type OpsSignalSources = typeof OPS_SIGNAL_SOURCES;
