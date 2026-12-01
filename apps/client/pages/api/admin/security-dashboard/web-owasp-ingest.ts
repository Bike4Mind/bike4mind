import type { Request, Response } from 'express';
import { baseApi } from '@server/middlewares/baseApi';
import {
  securityDashboardSnapshotRepository,
  type ISecurityDashboardSnapshotDocument,
  type SecurityDashboardStatus,
} from '@bike4mind/database';
import { Resource } from 'sst';
import { isUnconfiguredSecret } from '@bike4mind/common';
import { SQSClient, SendMessageCommand } from '@aws-sdk/client-sqs';
import { verifyIngestToken } from '@bike4mind/server-utils/security/ingestToken';
import {
  computeDeterministicStatus,
  computeWebsiteScore,
} from '@bike4mind/server-utils/security/securityDashboardScoring';
import { resolveCheckedAt } from '@bike4mind/server-utils/security/resolveCheckedAt';
import { scanFindingsQueueUrl } from '@bike4mind/server-utils/security/scanFindingsQueue';
import { Logger } from '@bike4mind/observability';

const logger = new Logger({ metadata: { service: 'web-owasp-ingest' } });
const sqsClient = new SQSClient({});

interface ZapCounts {
  critical: number;
  high: number;
  medium: number;
  low: number;
}

interface ZapAlertInstance {
  uri: string;
  param?: string;
  evidence?: string;
  otherinfo?: string;
}

interface ZapAlertInput {
  id: string;
  title: string;
  severity: 'low' | 'medium' | 'high' | 'critical';
  description: string;
  recommendation?: string;
  documentationUrl?: string;
  /** Full instance details from ZAP report - stripped before MongoDB, forwarded to SQS for triage */
  instances?: ZapAlertInstance[];
}

interface ZapIngestBody {
  stage?: string;
  targetUrl: string;
  counts: ZapCounts;
  alerts: ZapAlertInput[];
  startedAt?: string;
  finishedAt?: string;
}

function stripHtml(input?: string): string | undefined {
  if (!input) return input;
  // Remove common block tags but preserve spacing
  const withoutParagraphs = input.replace(/<\/?p[^>]*>/gi, ' ');
  // Replace <br> with newlines
  const withNewlines = withoutParagraphs.replace(/<br\s*\/?>/gi, '\n');
  // Strip any remaining tags
  const withoutTags = withNewlines.replace(/<[^>]+>/g, '');
  return withoutTags.replace(/\s+/g, ' ').trim();
}

function computeStatusAndScore(counts: ZapCounts): {
  status: SecurityDashboardStatus;
  score: number;
  summary: string;
} {
  const score = computeWebsiteScore(counts);
  const status = computeDeterministicStatus(counts, score);
  const summary =
    counts.critical === 0 && counts.high === 0 && counts.medium === 0 && counts.low === 0
      ? 'No OWASP ZAP alerts detected in the latest scan.'
      : `${[
          counts.critical ? `${counts.critical} critical` : null,
          counts.high ? `${counts.high} high` : null,
          counts.medium ? `${counts.medium} medium` : null,
          counts.low ? `${counts.low} low` : null,
        ]
          .filter(Boolean)
          .join(', ')} OWASP ZAP alerts in the latest scan.`;

  return { status, score, summary };
}

const handler = baseApi<Request, Response>({ auth: false }).post(async (req: Request, res: Response) => {
  const ingestToken =
    // Prefer SST Resource binding in deployed environments
    Resource.SECOPS_ZAP_INGEST_TOKEN?.value || process.env.SECOPS_ZAP_INGEST_TOKEN;
  if (isUnconfiguredSecret(ingestToken)) {
    return res.status(500).json({ error: 'Security ingest token is not configured.' });
  }

  if (!verifyIngestToken(req, 'x-security-ingest-token', ingestToken)) {
    return res.status(403).json({ error: 'Invalid ingest token.' });
  }

  const body = req.body as Partial<ZapIngestBody> | undefined;
  const { targetUrl, counts, alerts, stage: rawStage, startedAt, finishedAt } = body || {};

  if (!targetUrl || !counts || typeof counts !== 'object') {
    return res.status(400).json({ error: 'Invalid payload: targetUrl and counts are required.' });
  }

  const stage = rawStage || process.env.SST_STAGE || process.env.NODE_ENV || process.env.SEED_STAGE_NAME || 'unknown';

  const safeCounts: ZapCounts = {
    critical: Number(counts.critical || 0),
    high: Number(counts.high || 0),
    medium: Number(counts.medium || 0),
    low: Number(counts.low || 0),
  };

  const { status, score, summary } = computeStatusAndScore(safeCounts);

  const findings: ISecurityDashboardSnapshotDocument['findings'] = (alerts || []).map(alert => ({
    id: alert.id,
    title: alert.title,
    severity: alert.severity,
    description: stripHtml(alert.description) || alert.description,
    recommendation: stripHtml(alert.recommendation) || alert.recommendation,
    documentationUrl: alert.documentationUrl,
  }));

  const checkedAt = resolveCheckedAt(finishedAt, startedAt);

  const snapshot = await securityDashboardSnapshotRepository.create({
    stage,
    scanType: 'web-owasp',
    targetUrl,
    status,
    score,
    summary,
    findings, // instances stripped - not stored in MongoDB (security concern)
    checkedAt,
  } as unknown as ISecurityDashboardSnapshotDocument);

  // Tells the consumer whether the alert list covers every reported finding.
  const findingsComplete =
    Array.isArray(alerts) &&
    alerts.length === safeCounts.critical + safeCounts.high + safeCounts.medium + safeCounts.low;

  // The full payload (with instances) goes to the scan findings queue when a package contributes one.
  try {
    const queueUrl = scanFindingsQueueUrl();
    if (!queueUrl) {
      logger.debug('No scan findings queue; ZAP findings not published', { stage });
    } else {
      await sqsClient.send(
        new SendMessageCommand({
          QueueUrl: queueUrl,
          MessageBody: JSON.stringify({
            stage,
            scanSource: 'web-owasp' as const,
            snapshotId: snapshot.id,
            targetUrl,
            findingsComplete,
            findings: (alerts || []).map(alert => ({
              id: alert.id,
              title: alert.title,
              severity: alert.severity,
              description: stripHtml(alert.description) || alert.description,
              recommendation: stripHtml(alert.recommendation) || alert.recommendation,
              documentationUrl: alert.documentationUrl,
              instances: alert.instances ?? [],
            })),
          }),
        })
      );
      logger.info('Published ZAP findings to the scan findings queue', { stage, findingCount: alerts?.length ?? 0 });
    }
  } catch (err) {
    // Non-fatal: a failed publish must never block the ingest response
    logger.error('Failed to publish ZAP findings to the scan findings queue (non-fatal)', {
      error: err instanceof Error ? err.message : String(err),
    });
  }

  return res.status(201).json(snapshot);
});

export default handler;

export const config = {
  api: {
    externalResolver: true,
  },
};
