import { handler as runCloudScan } from '@bike4mind/server-utils/security/cloudScan';
import { scanFindingsQueueUrl } from '@bike4mind/server-utils/security/scanFindingsQueue';
import { SQSClient, SendMessageCommand } from '@aws-sdk/client-sqs';
import { Logger } from '@bike4mind/observability';

const sqsClient = new SQSClient({});

export const handler = async (event?: { trigger?: string }): Promise<void> => {
  const snapshot = await runCloudScan();
  if (event?.trigger !== 'manual') return;

  const findings = snapshot.findings.filter(f => f.severity === 'critical' || f.severity === 'high');
  if (findings.length === 0) return;

  try {
    const queueUrl = scanFindingsQueueUrl();
    if (!queueUrl) {
      Logger.debug('No scan findings queue; Cloud findings not published', { stage: snapshot.stage });
      return;
    }
    await sqsClient.send(
      new SendMessageCommand({
        QueueUrl: queueUrl,
        MessageBody: JSON.stringify({
          stage: snapshot.stage,
          scanSource: 'cloud',
          snapshotId: snapshot.id,
          targetUrl: 'aws:cloud-infrastructure',
          findings: findings.map(f => ({
            id: f.id,
            title: f.title,
            severity: f.severity,
            description: f.description,
            recommendation: f.recommendation,
            documentationUrl: f.documentationUrl,
            instances: [],
          })),
        }),
      })
    );
    Logger.info('Published Cloud findings to the scan findings queue', {
      stage: snapshot.stage,
      findingCount: findings.length,
    });
  } catch (error) {
    Logger.error('Failed to publish Cloud findings to the scan findings queue (non-fatal)', {
      error: error instanceof Error ? error.message : String(error),
    });
  }
};
