#!/usr/bin/env tsx

import { ACTIVITY_INSIGHTS_MAX_SUBJECTS } from '@bike4mind/common';
import { Logger } from '@bike4mind/observability';
import { randomUUID } from 'crypto';
import { counterService, isPlatformCompletionAccountingError } from '@bike4mind/services';
import { ActivityInsightsRun } from '@bike4mind/server-utils/services/activityInsightsRun';
import { resolveManualActivityInsightsModel } from '@bike4mind/server-utils/services/activityInsightsManual';
import { pathToFileURL } from 'node:url';
import dayjs from 'dayjs';
import isoWeek from 'dayjs/plugin/isoWeek';
import { connectDB, counterLogRepository, adminSettingsRepository } from '@bike4mind/database';
import { Resource } from 'sst';

const generateDailyReport = counterService.generateDailyReport;
const generateAIInsights = counterService.generateAIInsights;
const formatWeeklySlackMessage = counterService.formatWeeklySlackMessage;

dayjs.extend(isoWeek);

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
  functionName: context.functionName ?? 'WeeklyUserActivity',
  functionVersion: context.functionVersion ?? 'latest',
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

export class WeeklyInsightsGenerator {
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

    let run: ActivityInsightsRun | undefined;
    try {
      // Must stay above the maxTimeMS in CounterLogRepository.metricsByDate, or the socket closes first.
      await connectDB(Resource.MONGODB_URI.value.replace('%STAGE%', this.options.stage), logger, {
        socketTimeoutMS: 150_000,
      });
      logger.log('Connected to database');

      // Calculate the week dates
      let startDate: string;
      let endDate: string;
      let processDate: string;

      const weekSpec = process.env.WEEK;
      const today = dayjs();

      if (weekSpec) {
        // Parse YYYY-WW format
        const [year, week] = weekSpec.split('-');
        if (!year || !week) {
          throw new Error('Invalid week format. Please use YYYY-WW (e.g., 2024-01)');
        }
        const weekNum = parseInt(week, 10);
        if (isNaN(weekNum) || weekNum < 1 || weekNum > 53) {
          throw new Error('Invalid week number. Must be between 1 and 53');
        }

        // Set to the Monday of the specified week
        const date = dayjs().year(parseInt(year)).isoWeek(weekNum).startOf('isoWeek');
        startDate = date.format('YYYY-MM-DD');
        endDate = date.add(6, 'days').format('YYYY-MM-DD');

        // If it's a past week, use end of day on Sunday
        processDate = dayjs(endDate).isBefore(today, 'day')
          ? dayjs(endDate).endOf('day').format('YYYY-MM-DD HH:mm:ss.SSS')
          : endDate;
      } else {
        // Default to the last completed ISO week, like the weekly cron
        const lastWeek = today.subtract(1, 'week');
        startDate = lastWeek.startOf('isoWeek').format('YYYY-MM-DD');
        endDate = lastWeek.endOf('isoWeek').format('YYYY-MM-DD');
        processDate = lastWeek.endOf('isoWeek').format('YYYY-MM-DD HH:mm:ss.SSS');
      }

      logger.log(`Generating weekly insights for ${startDate} to ${endDate} in ${this.options.stage} environment`);

      logger.log('Activity report recovery identity:', this.executionId);
      run = await ActivityInsightsRun.acquire(
        {
          executionId: this.executionId,
          reportType: 'weekly',
          startDate: startDate,
          endDate: endDate,
        },
        { stage: Resource.App.stage, deadlineAt: Date.now() + 10 * 60_000 }
      );
      if (run.completed) return 0;
      let message = run.result?.message;
      if (!run.result) {
        const credentials = await resolveManualActivityInsightsModel(this.options.apiKey);

        const report = await generateDailyReport(
          {
            date: processDate,
            startDate,
            endDate,
          },
          {
            db: { counterLogs: counterLogRepository },
            logger: logger as any,
            privacySubjectLimit: ACTIVITY_INSIGHTS_MAX_SUBJECTS,
          }
        );
        if (!report) {
          throw new Error('Failed to generate report - no data returned');
        }

        // Format percentages in the report metrics
        if (report.metrics) {
          for (const [, metric] of Object.entries(report.metrics)) {
            if ('weekOverWeekChange' in metric) {
              metric.weekOverWeekChange = Number(metric.weekOverWeekChange.toFixed(2));
            }
            if ('monthOverMonthChange' in metric) {
              metric.monthOverMonthChange = Number(metric.monthOverMonthChange.toFixed(2));
            }
          }
        }

        logger.log(
          'Generated report from database:',
          Object.fromEntries(Object.entries(report).filter(([key]) => key !== 'privacySubjectIds'))
        );

        await run.bindSubjects(report.privacySubjectIds);
        const formatMessage = (aiInsights: string | null): string => {
          const messageData = {
            weekStart: startDate,
            weekEnd: endDate,
            metrics: report.metrics || {},
            userActivity: report.userActivity || {
              totalUniqueUsers: 0,
              internalUsers: 0,
              externalUsers: 0,
              topUsers: [],
              topModels: [],
            },
            aiInsights,
            peakDay: report['peakDay'] ? JSON.parse(JSON.stringify(report['peakDay'])) : undefined,
            peakTime: report['peakTime'] ? JSON.parse(JSON.stringify(report['peakTime'])) : undefined,
            lastWeekPeakDay: report['lastWeekPeakDay']
              ? JSON.parse(JSON.stringify(report['lastWeekPeakDay']))
              : undefined,
            lastWeekPeakTime: report['lastWeekPeakTime']
              ? JSON.parse(JSON.stringify(report['lastWeekPeakTime']))
              : undefined,
            topOrganizations: report.topOrganizations,
          };

          return formatWeeklySlackMessage(process.env.APP_NAME || '', messageData);
        };
        run.refreshProviderDeadline();
        try {
          await run.assertProviderReady();
          await generateAIInsights(report, credentials.apiKey, true, {
            model: credentials.model,
            accounting: run.context,
            callKey: run.callKey,
            onGenerated: async content => {
              await run!.saveGenerated({
                message: formatMessage(content),
                displayDate: `${startDate} to ${endDate}`,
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
          await run.saveFallback({
            message: formatMessage(null),
            displayDate: `${startDate} to ${endDate}`,
            hasInsights: false,
          });
        message = run.result!.message;
      }
      await run.assertDeliverable();
      console.log(`\n=== Weekly Report for ${startDate} to ${endDate} ===\n`);
      console.log(message);

      try {
        // Reconnect to read the webhook setting from admin settings.
        await connectDB(Resource.MONGODB_URI.value.replace('%STAGE%', Resource.App.stage), logger);

        const slackWebhookUrl = await getSlackWebhookUrl();

        if (slackWebhookUrl) {
          try {
            await run.deliver(async () => {
              const response = await fetch(slackWebhookUrl, {
                method: 'POST',
                headers: {
                  'Content-Type': 'application/json',
                },
                body: JSON.stringify({ text: message }),
              });
              if (!response.ok) throw new Error(`HTTP error! status: ${response.status}`);
            });
            logger.log('Weekly Slack report sent successfully');
            return { status: 'success', weekEnd: endDate };
          } catch (error) {
            logger.error('Failed to send Slack message:', error);
            throw error;
          }
        } else {
          const msg = 'SlackWebhookUrl not configured in admin settings or config';
          logger.error(msg);
          throw new Error(msg);
        }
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
      const errorMessage = error instanceof Error ? error.message : String(error);
      const stackTrace = error instanceof Error ? error.stack : 'No stack trace';
      logger.error('Error in weekly user activity report:', { error: errorMessage, stack: stackTrace });
      throw error;
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const generator = new WeeklyInsightsGenerator({
    date: process.env.DATE,
    stage: Resource.App.stage,
    apiKey: process.env.API_KEY,
  });

  generator
    .run()
    .then(() => {
      console.log('Weekly insights generation completed successfully');
      process.exit(0);
    })
    .catch(error => {
      console.error('Failed to generate insights:', error);
      process.exit(1);
    });
}
