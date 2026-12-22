#!/usr/bin/env tsx

import { ACTIVITY_INSIGHTS_MAX_SUBJECTS } from '@bike4mind/common';
import { Logger } from '@bike4mind/observability';
import { randomUUID } from 'crypto';
import { counterService, isPlatformCompletionAccountingError } from '@bike4mind/services';
import { ActivityInsightsRun } from '@bike4mind/server-utils/services/activityInsightsRun';
import { resolveManualActivityInsightsModel } from '@bike4mind/server-utils/services/activityInsightsManual';
import { pathToFileURL } from 'node:url';
import { connectDB, counterLogRepository, adminSettingsRepository } from '@bike4mind/database';
import dayjs from 'dayjs';
import { Resource } from 'sst';

const generateDailyReport = counterService.generateDailyReport;
const generateAIInsights = counterService.generateAIInsights;
const formatCustomSlackMessage = counterService.formatCustomSlackMessage;

// Add SST Config type declarations

export interface ConfigTypes {
  APP: string;
  MONGODB_URI: string;
  SLACK_WEBHOOK_URL: string;
}

interface ExecutionContext {
  awsRequestId?: string;
  functionName?: string;
  functionVersion?: string;
}

const contextToLogs = (context: ExecutionContext) => ({
  requestId: context.awsRequestId ?? randomUUID(),
  functionName: context.functionName,
  functionVersion: context.functionVersion,
  stage: Resource.App.stage,
});

// Resolve the Slack webhook URL from admin settings, falling back to config.
async function getSlackWebhookUrl(): Promise<string | undefined> {
  try {
    const slackSetting = await adminSettingsRepository.getSettingsValue('SlackGeneralWebhookUrl');
    return slackSetting || Resource.SLACK_WEBHOOK_URL.value;
  } catch (error) {
    console.error('Error getting SlackGeneralWebhookUrl from settings:', error);
    return Resource.SLACK_WEBHOOK_URL.value;
  }
}

export class DailyInsightsGenerator {
  readonly executionId = process.env.REPORT_EXECUTION_ID ?? randomUUID();
  private options: {
    date?: string;
    stage: string;
    apiKey?: string;
  };

  constructor(options: { date?: string; stage: string; apiKey?: string }) {
    if (options.stage !== Resource.App.stage)
      throw new Error('Activity report stage must match the configured runtime');
    this.options = options;
  }

  async run() {
    const logger = new Logger().withMetadata(contextToLogs({}));
    const today = this.options.date || dayjs().format('YYYY-MM-DD');
    logger.log(`Generating insights for ${today} in ${this.options.stage} environment`);

    let run: ActivityInsightsRun | undefined;
    try {
      // Must stay above the maxTimeMS in CounterLogRepository.metricsByDate, or the socket closes first.
      await connectDB(Resource.MONGODB_URI.value.replace('%STAGE%', Resource.App.stage), logger, {
        socketTimeoutMS: 150_000,
      });

      logger.log('Activity report recovery identity:', this.executionId);
      run = await ActivityInsightsRun.acquire(
        {
          executionId: this.executionId,
          reportType: 'daily',
          startDate: today,
          endDate: today,
        },
        { stage: Resource.App.stage, deadlineAt: Date.now() + 10 * 60_000 }
      );
      if (run.completed) return 0;
      let message = run.result?.message;
      if (!run.result) {
        const credentials = await resolveManualActivityInsightsModel(this.options.apiKey);

        let report;
        try {
          report = await generateDailyReport(
            { date: today },
            {
              db: { counterLogs: counterLogRepository },
              logger: logger as any,
              privacySubjectLimit: ACTIVITY_INSIGHTS_MAX_SUBJECTS,
            }
          );
          logger.log(
            'Generated report from database:',
            Object.fromEntries(Object.entries(report).filter(([key]) => key !== 'privacySubjectIds'))
          );
        } catch (dbError) {
          logger.error('Failed to generate report from database:', dbError);
          throw dbError;
        }

        if (!report) {
          throw new Error('Failed to generate report - no data returned');
        }

        await run.bindSubjects(report.privacySubjectIds);
        const formatMessage = (aiInsights: string | null): string => {
          return formatCustomSlackMessage(process.env.APP_NAME || '', {
            ...report,
            aiInsights,
            date: today,
          });
        };
        run.refreshProviderDeadline();
        try {
          await run.assertProviderReady();
          await generateAIInsights(report, credentials.apiKey, false, {
            model: credentials.model,
            accounting: run.context,
            callKey: run.callKey,
            onGenerated: async content => {
              await run!.saveGenerated({
                message: formatMessage(content),
                displayDate: today,
                hasInsights: !!content,
                hadProviderCall: true,
              });
            },
          });
        } catch (error) {
          if (isPlatformCompletionAccountingError(error)) throw error;
          logger.error('Failed to generate AI insights:', error);
        }
        if (!run.result)
          await run.saveFallback({ message: formatMessage(null), displayDate: today, hasInsights: false });
        message = run.result!.message;
      }
      await run.assertDeliverable();
      logger.log('Slack message:', message);

      try {
        // Reconnect to read the webhook setting from admin settings.
        await connectDB(Resource.MONGODB_URI.value.replace('%STAGE%', Resource.App.stage), logger);

        const slackWebhookUrl = await getSlackWebhookUrl();
        if (!slackWebhookUrl) {
          throw new Error('SlackGeneralWebhookUrl not configured in admin settings or config');
        }

        await run.deliver(async () => {
          const response = await fetch(slackWebhookUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ text: message }),
          });
          if (!response.ok) throw new Error(`Slack webhook responded with status ${response.status}`);
        });
        logger.log('Slack report sent successfully');
      } catch (settingsError) {
        logger.error('Error getting Slack webhook URL from settings:', settingsError);
        throw settingsError;
      }

      return 0;
    } catch (error) {
      if (run) {
        try {
          await run.retryable();
        } catch (receiptError) {
          logger.warn('Could not release activity report', { error: receiptError });
        }
      }
      logger.error('Error in user activity report:', error);
      throw error;
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const generator = new DailyInsightsGenerator({
    date: process.env.DATE,
    stage: Resource.App.stage,
    apiKey: process.env.API_KEY,
  });

  generator
    .run()
    .then(() => {
      console.log('Daily insights generation completed successfully');
      process.exit(0);
    })
    .catch(error => {
      console.error('Failed to generate insights:', error);
      process.exit(1);
    });
}
