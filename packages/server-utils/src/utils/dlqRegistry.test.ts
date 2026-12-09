import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// vi.hoisted runs before vi.mock hoisting, making mockDlqUrls available in the factory
const mockDlqUrls = vi.hoisted(() => ({
  'fab-file-vectorize': 'https://sqs.us-east-2.amazonaws.com/123456789/fabFileVectorizeQueueDLQ',
  'fab-file-chunk': 'https://sqs.us-east-2.amazonaws.com/123456789/fabFileChunkQueueDLQ',
  'image-generation': 'https://sqs.us-east-2.amazonaws.com/123456789/imageGenerationDLQ',
  'image-edit': 'https://sqs.us-east-2.amazonaws.com/123456789/imageEditDLQ',
  'generation-callback': 'https://sqs.us-east-2.amazonaws.com/123456789/generationCallbackQueueDLQ',
  'generation-job': 'https://sqs.us-east-2.amazonaws.com/123456789/generationJobDLQ',
  'render-job': 'https://sqs.us-east-2.amazonaws.com/123456789/renderJobDLQ',
  'research-engine': 'https://sqs.us-east-2.amazonaws.com/123456789/researchEngineQueueDLQ',
  'release-notes': 'https://sqs.us-east-2.amazonaws.com/123456789/whatsNewGenerationQueueDLQ',
  'notebook-curation': 'https://sqs.us-east-2.amazonaws.com/123456789/notebookCurationQueueDLQ',
  'agent-proactive-message': 'https://sqs.us-east-2.amazonaws.com/123456789/agentProactiveMessageQueueDLQ',
  'slack-export': 'https://sqs.us-east-2.amazonaws.com/123456789/slackExportQueueDLQ',
  'github-webhook': 'https://sqs.us-east-2.amazonaws.com/123456789/githubWebhookQueueDLQ',
  'webhook-delivery': 'https://sqs.us-east-2.amazonaws.com/123456789/webhookDeliveryQueueDLQ',
  'quest-export': 'https://sqs.us-east-2.amazonaws.com/123456789/questExportQueueDLQ',
  'callable-function-call': 'https://sqs.us-east-2.amazonaws.com/123456789/callableFunctionCallQueueDLQ',
  'account-data-export': 'https://sqs.us-east-2.amazonaws.com/123456789/accountDataExportQueueDLQ',
  'account-erasure': 'https://sqs.us-east-2.amazonaws.com/123456789/accountErasureQueueDLQ',
  'email-ingestion': 'https://sqs.us-east-2.amazonaws.com/123456789/emailIngestionQueueDLQ',
  'email-analysis': 'https://sqs.us-east-2.amazonaws.com/123456789/emailAnalysisQueueDLQ',
  'email-batch': 'https://sqs.us-east-2.amazonaws.com/123456789/emailBatchQueueDLQ',
  'email-job': 'https://sqs.us-east-2.amazonaws.com/123456789/emailJobQueueDLQ',
  'tavern-heartbeat': 'https://sqs.us-east-2.amazonaws.com/123456789/tavernHeartbeatQueueDLQ',
  'deep-agent-wake': 'https://sqs.us-east-2.amazonaws.com/123456789/deepAgentWakeQueueDLQ',
  'sre-fix': 'https://sqs.us-east-2.amazonaws.com/123456789/sreFixQueueDLQ',
  'sre-job': 'https://sqs.us-east-2.amazonaws.com/123456789/sreJobQueueDLQ',
  'overwatch-analytics': 'https://sqs.us-east-2.amazonaws.com/123456789/overwatchAnalyticsQueueDLQ',
  'overwatch-analytics-emit': 'https://sqs.us-east-2.amazonaws.com/123456789/overwatchAnalyticsEmitDLQ',
  'agent-continuation': 'https://sqs.us-east-2.amazonaws.com/123456789/agentContinuationQueueDLQ',
  'optihashi-run-completion': 'https://sqs.us-east-2.amazonaws.com/123456789/optihashiRunCompletionQueueDLQ',
  'bob-run': 'https://sqs.us-east-2.amazonaws.com/123456789/bobRunQueueDLQ',
  'libreoncology-audio-render': 'https://sqs.us-east-2.amazonaws.com/123456789/libreoncologyAudioRenderQueueDLQ',
  'data-lake-cleanup': 'https://sqs.us-east-2.amazonaws.com/123456789/dataLakeCleanupQueueDLQ',
  'data-lake-research': 'https://sqs.us-east-2.amazonaws.com/123456789/dataLakeResearchQueueDLQ',
  'data-lake-taxonomy': 'https://sqs.us-east-2.amazonaws.com/123456789/dataLakeTaxonomyQueueDLQ',
  'lake-memory': 'https://sqs.us-east-2.amazonaws.com/123456789/lakeMemoryQueueDLQ',
  'risk-evidence': 'https://sqs.us-east-2.amazonaws.com/123456789/riskEvidenceQueueDLQ',
  'lake-inconsistency-model': 'https://sqs.us-east-2.amazonaws.com/123456789/lakeInconsistencyModelQueueDLQ',
  'drive-lake-ingest': 'https://sqs.us-east-2.amazonaws.com/123456789/driveLakeIngestQueueDLQ',
  'drive-disconnect-purge': 'https://sqs.us-east-2.amazonaws.com/123456789/driveDisconnectPurgeQueueDLQ',
  'github-lake-ingest': 'https://sqs.us-east-2.amazonaws.com/123456789/githubLakeIngestQueueDLQ',
  'github-lake-revoke': 'https://sqs.us-east-2.amazonaws.com/123456789/githubLakeRevokeQueueDLQ',
  'publish-thumbnail': 'https://sqs.us-east-2.amazonaws.com/123456789/publishThumbnailQueueDLQ',
  'loop-dispatch': 'https://sqs.us-east-2.amazonaws.com/123456789/loopDispatchQueueDLQ',
  ...Object.fromEntries(
    [
      'young-account-spend-alert',
      'api-probe-detector',
      'loop-scheduler',
      'detection-clear-case-digest',
      'cloud-security-scan',
      'image-moderation-review-sweep',
      'spend-monitor',
      'signup-grant-held-release',
      'revenue-snapshot',
      'subscription-reconciliation',
      'account-deletion-sweep',
      'dlq-triage-sweep',
      'organization-retention',
      'data-retention-enforcement',
      'fab-file-moderation',
      'telemetry-alert-rule',
      'moderation-alerts',
      'session-enrichment',
      'billing-events',
      'email-events',
      'push-events',
      'notebook-events',
      'completion-events',
      'business-metric-alerts',
      'side-app-health-alerts',
      'status-tick',
      'integration-health-check',
      'alarm-handler',
    ].map(label => [label, `https://sqs.us-east-2.amazonaws.com/123456789/${label}`])
  ),
  'generated-media-purge': 'https://sqs.us-east-2.amazonaws.com/123456789/generatedMediaPurgeQueueDLQ',
}));

const mockSourceQueueUrls = vi.hoisted(() => ({
  fabFileVectorizeQueue: 'https://sqs.us-east-2.amazonaws.com/123456789/fabFileVectorizeQueue',
  fabFileChunkQueue: 'https://sqs.us-east-2.amazonaws.com/123456789/fabFileChunkQueue',
  imageGenerationQueue: 'https://sqs.us-east-2.amazonaws.com/123456789/imageGenerationQueue',
  imageEditQueue: 'https://sqs.us-east-2.amazonaws.com/123456789/imageEditQueue',
  generationCallbackQueue: 'https://sqs.us-east-2.amazonaws.com/123456789/generationCallbackQueue',
  generationJobQueue: 'https://sqs.us-east-2.amazonaws.com/123456789/generationJobQueue',
  renderJobQueue: 'https://sqs.us-east-2.amazonaws.com/123456789/renderJobQueue',
  researchEngineQueue: 'https://sqs.us-east-2.amazonaws.com/123456789/researchEngineQueue',
  whatsNewGenerationQueue: 'https://sqs.us-east-2.amazonaws.com/123456789/whatsNewGenerationQueue',
  notebookCurationQueue: 'https://sqs.us-east-2.amazonaws.com/123456789/notebookCurationQueue',
  agentProactiveMessageQueue: 'https://sqs.us-east-2.amazonaws.com/123456789/agentProactiveMessageQueue',
  slackExportQueue: 'https://sqs.us-east-2.amazonaws.com/123456789/slackExportQueue',
  githubWebhookQueue: 'https://sqs.us-east-2.amazonaws.com/123456789/githubWebhookQueue',
  webhookDeliveryQueue: 'https://sqs.us-east-2.amazonaws.com/123456789/webhookDeliveryQueue',
  questExportQueue: 'https://sqs.us-east-2.amazonaws.com/123456789/questExportQueue',
  callableFunctionCallQueue: 'https://sqs.us-east-2.amazonaws.com/123456789/callableFunctionCallQueue',
  accountDataExportQueue: 'https://sqs.us-east-2.amazonaws.com/123456789/accountDataExportQueue',
  accountErasureQueue: 'https://sqs.us-east-2.amazonaws.com/123456789/accountErasureQueue',
  emailIngestionQueue: 'https://sqs.us-east-2.amazonaws.com/123456789/emailIngestionQueue',
  emailAnalysisQueue: 'https://sqs.us-east-2.amazonaws.com/123456789/emailAnalysisQueue',
  emailBatchQueue: 'https://sqs.us-east-2.amazonaws.com/123456789/emailBatchQueue',
  emailJobQueue: 'https://sqs.us-east-2.amazonaws.com/123456789/emailJobQueue',
  tavernHeartbeatQueue: 'https://sqs.us-east-2.amazonaws.com/123456789/tavernHeartbeatQueue',
  deepAgentWakeQueue: 'https://sqs.us-east-2.amazonaws.com/123456789/deepAgentWakeQueue',
  sreFixQueue: 'https://sqs.us-east-2.amazonaws.com/123456789/sreFixQueue',
  sreJobQueue: 'https://sqs.us-east-2.amazonaws.com/123456789/sreJobQueue',
  overwatchAnalyticsQueue: 'https://sqs.us-east-2.amazonaws.com/123456789/overwatchAnalyticsQueue',
  agentContinuationQueue: 'https://sqs.us-east-2.amazonaws.com/123456789/agentContinuationQueue',
  loopDispatchQueue: 'https://sqs.us-east-2.amazonaws.com/123456789/loopDispatchQueue',
  optihashiRunCompletionQueue: 'https://sqs.us-east-2.amazonaws.com/123456789/optihashiRunCompletionQueue',
  bobRunQueue: 'https://sqs.us-east-2.amazonaws.com/123456789/bobRunQueue',
  libreoncologyAudioRenderQueue: 'https://sqs.us-east-2.amazonaws.com/123456789/libreoncologyAudioRenderQueue',
  dataLakeCleanupQueue: 'https://sqs.us-east-2.amazonaws.com/123456789/dataLakeCleanupQueue',
  dataLakeResearchQueue: 'https://sqs.us-east-2.amazonaws.com/123456789/dataLakeResearchQueue',
  dataLakeTaxonomyQueue: 'https://sqs.us-east-2.amazonaws.com/123456789/dataLakeTaxonomyQueue',
  lakeMemoryQueue: 'https://sqs.us-east-2.amazonaws.com/123456789/lakeMemoryQueue',
  riskEvidenceQueue: 'https://sqs.us-east-2.amazonaws.com/123456789/riskEvidenceQueue',
  lakeInconsistencyModelQueue: 'https://sqs.us-east-2.amazonaws.com/123456789/lakeInconsistencyModelQueue',
  driveLakeIngestQueue: 'https://sqs.us-east-2.amazonaws.com/123456789/driveLakeIngestQueue',
  driveDisconnectPurgeQueue: 'https://sqs.us-east-2.amazonaws.com/123456789/driveDisconnectPurgeQueue',
  githubLakeIngestQueue: 'https://sqs.us-east-2.amazonaws.com/123456789/githubLakeIngestQueue',
  githubLakeRevokeQueue: 'https://sqs.us-east-2.amazonaws.com/123456789/githubLakeRevokeQueue',
  publishThumbnailQueue: 'https://sqs.us-east-2.amazonaws.com/123456789/publishThumbnailQueue',
  generatedMediaPurgeQueue: 'https://sqs.us-east-2.amazonaws.com/123456789/generatedMediaPurgeQueue',
}));

// Mock SST Resource bindings: both DLQ and source queue URLs via Linkables
vi.mock('sst', () => ({
  Resource: {
    dlqUrls: mockDlqUrls,
    sourceQueueUrls: mockSourceQueueUrls,
  },
}));

import {
  coreDlqDescriptors,
  getDlqRegistry,
  DLQ_STALE_WHEN,
  getDlqByLabel,
  getSourceQueueUrl,
  getDlqUrl,
  missingQueueHelp,
  entityAt,
  firstEntity,
  noEntity,
  describeDlqMessage,
} from './dlqRegistry';

const PARTITION = 'aws';

describe('dlqRegistry', () => {
  describe('getDlqRegistry', () => {
    it('returns every DLQ entry', () => {
      const registry = getDlqRegistry();
      expect(registry.map(entry => entry.label).sort()).toEqual(Object.keys(mockDlqUrls).sort());
    });

    it('each entry has required fields', () => {
      for (const entry of getDlqRegistry()) {
        expect(entry.label).toBeTruthy();
        expect(entry.displayName).toBeTruthy();
        expect(entry.application).toBeTruthy();
        if (entry.sourceQueue === null) expect(entry.replay).toBe('unsafe');
        else expect(entry.sourceQueue).toBeTruthy();
      }
    });

    it('labels are unique', () => {
      const labels = getDlqRegistry().map(e => e.label);
      expect(new Set(labels).size).toBe(labels.length);
    });

    it('getDlqUrl returns DLQ URL from Resource.dlqUrls Linkable', () => {
      for (const entry of getDlqRegistry()) {
        const dlqUrl = getDlqUrl(entry.label);
        expect(typeof dlqUrl).toBe('string');
        expect(dlqUrl).toContain('sqs.us-east-2.amazonaws.com');
        expect(dlqUrl).toBe(mockDlqUrls[entry.label as keyof typeof mockDlqUrls]);
      }
    });

    it('getSourceQueueUrl returns source URL from Resource binding', () => {
      for (const entry of getDlqRegistry()) {
        if (entry.sourceQueue === null) continue;
        const sourceUrl = getSourceQueueUrl(entry.sourceQueue as Parameters<typeof getSourceQueueUrl>[0]);
        expect(typeof sourceUrl).toBe('string');
        expect(sourceUrl).toContain('sqs.us-east-2.amazonaws.com');
      }
    });

    it('classifies replay safety from what the consumer does', () => {
      expect(getDlqByLabel('fab-file-chunk')?.replay).toBe('safe');
      expect(getDlqByLabel('fab-file-vectorize')?.replay).toBe('side-effects');
      expect(getDlqByLabel('webhook-delivery')?.replay).toBe('unsafe');
      expect(getDlqByLabel('account-data-export')?.replay).toBe('unsafe');
      expect(getDlqByLabel('agent-proactive-message')?.replay).toBe('unsafe');
      expect(getDlqByLabel('email-batch')?.replay).toBe('side-effects');
      expect(getDlqByLabel('email-job')?.replay).toBe('unsafe');
      expect(getDlqByLabel('drive-disconnect-purge')?.replay).toBe('safe');
      expect(getDlqByLabel('github-webhook')?.replay).toBe('unsafe');
    });

    it('every core entry has description, replay, replayNote, owner', () => {
      const incomplete = coreDlqDescriptors()
        .map(entry => ({ label: entry.label, missing: missingQueueHelp(entry) }))
        .filter(({ missing }) => missing.length > 0);
      expect(incomplete).toEqual([]);
    });

    it('flags stale dead letters only with a known staleWhen value', () => {
      const flagged = getDlqRegistry().filter(entry => entry.staleWhen !== undefined);
      for (const entry of flagged) expect(DLQ_STALE_WHEN).toContain(entry.staleWhen);
      const byLabel = (label: string) => getDlqRegistry().find(entry => entry.label === label)?.staleWhen;
      expect(byLabel('session-enrichment')).toBe('self-healing');
      // The queue also holds user-requested session.tag jobs, which nothing re-runs.
      expect(getDlqRegistry().find(entry => entry.label === 'session-enrichment')?.staleDetailTypes).toEqual([
        'session.summarize',
      ]);
      expect(byLabel('organization-retention')).toBe('superseded-schedule');
      // These handlers read the scheduled event time, so a late replay is not covered by a later run.
      expect(byLabel('spend-monitor')).toBeUndefined();
      expect(byLabel('young-account-spend-alert')).toBeUndefined();
      expect(byLabel('api-probe-detector')).toBeUndefined();
      expect(byLabel('detection-clear-case-digest')).toBeUndefined();
    });

    it('includes tavern-heartbeat entry', () => {
      const tavernEntry = getDlqRegistry().find(e => e.label === 'tavern-heartbeat');
      expect(tavernEntry).toBeDefined();
      expect(tavernEntry!.displayName).toBe('Tavern Heartbeat');
      expect(tavernEntry!.application).toBe('TavernHeartbeat');
    });
  });

  describe('getDlqByLabel', () => {
    it('returns the correct entry for a known label', () => {
      const entry = getDlqByLabel('slack-export');
      expect(entry).toBeDefined();
      expect(entry!.displayName).toBe('Slack Export');
      expect(entry!.application).toBe('SlackExport');
    });

    it('returns undefined for an unknown label', () => {
      expect(getDlqByLabel('nonexistent-queue')).toBeUndefined();
    });

    it('returns undefined for empty string', () => {
      expect(getDlqByLabel('')).toBeUndefined();
    });
  });

  describe('getSourceQueueUrl', () => {
    it('returns URL for a valid queue name', () => {
      const url = getSourceQueueUrl('imageGenerationQueue');
      expect(url).toBe('https://sqs.us-east-2.amazonaws.com/123456789/imageGenerationQueue');
    });

    it('returns URL for all queue names in the Linkable', () => {
      for (const [name, expectedUrl] of Object.entries(mockSourceQueueUrls)) {
        // SourceQueueName type is enforced at compile time; cast here since we're iterating mock keys
        const url = getSourceQueueUrl(name as Parameters<typeof getSourceQueueUrl>[0]);
        expect(url).toBe(expectedUrl);
      }
    });

    it('throws descriptive error for invalid queue name', () => {
      // @ts-expect-error testing runtime behavior with invalid name
      expect(() => getSourceQueueUrl('nonExistentQueue')).toThrow('Missing source queue URL for: nonExistentQueue');
    });
  });
});

describe('missingQueueHelp', () => {
  const valid = { description: 'Does a thing', replay: 'safe', replayNote: 'Upserts by id', owner: 'Platform ops' };

  it('returns nothing for a complete entry', () => {
    expect(missingQueueHelp(valid)).toEqual([]);
  });

  it('flags empty and whitespace-only strings', () => {
    expect(missingQueueHelp({ ...valid, description: '' })).toEqual(['description']);
    expect(missingQueueHelp({ ...valid, owner: '   ' })).toEqual(['owner']);
  });

  it('flags a missing key', () => {
    expect(missingQueueHelp({ description: valid.description, replay: valid.replay, owner: valid.owner })).toEqual([
      'replayNote',
    ]);
  });

  it('flags a replay value outside the enum', () => {
    expect(missingQueueHelp({ ...valid, replay: 'maybe' })).toEqual(['replay']);
    expect(missingQueueHelp({ ...valid, replay: undefined })).toEqual(['replay']);
  });

  it('flags every field of an entry with no help', () => {
    expect(missingQueueHelp({})).toEqual(['description', 'replayNote', 'owner', 'replay']);
  });
});

describe('dlqUrls Linkable', () => {
  // The mock above cannot catch a key renamed on one side only; read the real infra/web.ts instead.
  it('exposes a URL under every registry label, and nothing else', () => {
    const webTs = readFileSync(fileURLToPath(new URL('../../../../infra/web.ts', import.meta.url)), 'utf8');
    const block = webTs.slice(webTs.indexOf("new sst.Linkable('dlqUrls'"));
    const properties = block.slice(block.indexOf('{'), block.indexOf('\n});'));
    const linkableKeys = [...properties.matchAll(/['"]([a-z0-9-]+)['"]:/g)].map(m => m[1]).sort();

    expect(linkableKeys).toEqual(
      getDlqRegistry()
        .map(entry => entry.label)
        .sort()
    );
  });
});

describe('dead-letter message describe', () => {
  it('every core entry describes its messages', () => {
    const undescribed = coreDlqDescriptors()
      .filter(entry => typeof entry.describe !== 'function')
      .map(entry => entry.label);
    expect(undescribed).toEqual([]);
  });

  it('entityAt reads the first dotted path that holds a string or number', () => {
    const describe = entityAt('Quest', 'payload.questId', 'questId');
    expect(describe({ payload: { questId: 'q1' } })).toEqual({ type: 'Quest', id: 'q1' });
    expect(describe({ questId: 42 })).toEqual({ type: 'Quest', id: '42' });
    expect(entityAt('Notebook', 'sessionIds.0')({ sessionIds: ['s1', 's2'] })).toEqual({ type: 'Notebook', id: 's1' });
    expect(describe({ payload: {} })).toBeNull();
    expect(describe('not an object')).toBeNull();
  });

  it('firstEntity falls through to the next describer', () => {
    const describe = firstEntity(entityAt('Invoice', 'invoiceId'), entityAt('Subscription', 'subscriptionId'));
    expect(describe({ subscriptionId: 'sub_1' })).toEqual({ type: 'Subscription', id: 'sub_1' });
    expect(describe({})).toBeNull();
    expect(noEntity({ anything: 'x' })).toBeNull();
  });

  it('describeDlqMessage parses the body and tolerates non-JSON or a missing describe', () => {
    const entry = getDlqByLabel('fab-file-vectorize')!;
    expect(describeDlqMessage(entry, '{"fabFileId":"f1"}')).toEqual({ type: 'File', id: 'f1' });
    expect(describeDlqMessage(entry, 'not json')).toBeNull();
    expect(describeDlqMessage(entry, undefined)).toBeNull();
    expect(describeDlqMessage({ ...entry, describe: undefined }, '{"fabFileId":"f1"}')).toBeNull();
  });

  it("release-notes tells the two kinds on the merged What's New DLQ apart", () => {
    const entry = getDlqByLabel('release-notes')!;
    expect(describeDlqMessage(entry, '{"kind":"release-notes","releaseTag":"v1.2.3.4"}')).toEqual({
      type: 'Release',
      id: 'v1.2.3.4',
    });
    expect(describeDlqMessage(entry, '{"kind":"highlights","correlationId":"c1","environment":"dev"}')).toEqual({
      type: 'Highlights run',
      id: 'c1',
    });
  });
});

describe('describeDlqMessage for scheduled events', () => {
  const scheduledBody = JSON.stringify({
    'detail-type': 'Scheduled Event',
    source: 'aws.events',
    time: '2026-03-01T04:00:00Z',
    resources: [`arn:${PARTITION}:events:us-east-2:000000000000:rule/app-stage-Nightly`],
  });

  it('names a scheduled run by its time when the queue describes nothing', () => {
    expect(describeDlqMessage({ describe: () => null }, scheduledBody)).toEqual({
      type: 'Scheduled run',
      id: '2026-03-01T04:00:00.000Z',
    });
    expect(describeDlqMessage({}, scheduledBody)).toEqual({ type: 'Scheduled run', id: '2026-03-01T04:00:00.000Z' });
  });

  it("keeps the queue's own entity and returns null for other bodies", () => {
    expect(describeDlqMessage({ describe: () => ({ type: 'Job', id: 'j1' }) }, scheduledBody)).toEqual({
      type: 'Job',
      id: 'j1',
    });
    expect(describeDlqMessage({ describe: () => null }, '{"detail-type":"Other"}')).toBeNull();
    expect(describeDlqMessage({}, 'not json')).toBeNull();
  });
});
