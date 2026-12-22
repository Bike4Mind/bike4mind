import { ACTIVITY_INSIGHTS_MAX_SUBJECTS } from '@bike4mind/common';
import { Context } from 'aws-lambda';
import { Logger } from '@bike4mind/observability';
import { randomUUID } from 'crypto';
import { counterService, isPlatformCompletionAccountingError } from '@bike4mind/services';
import { ActivityInsightsRun } from '@bike4mind/server-utils/services/activityInsightsRun';
import { getSettingsMap } from '@bike4mind/utils';
import { connectDB, counterLogRepository, adminSettingsRepository } from '@bike4mind/database';
import dayjs from 'dayjs';
import isoWeek from 'dayjs/plugin/isoWeek';
import utc from 'dayjs/plugin/utc';
import {
  getEffectiveApiKeyByBackend,
  OperationsModelService,
} from '@bike4mind/server-utils/services/operationsModelService';
import { resolveSlackWebhookUrl } from '@bike4mind/server-utils/integrations/slack/slack';
import { Config } from '@bike4mind/server-utils/utils/config';
import { Resource } from 'sst';

dayjs.extend(isoWeek);
dayjs.extend(utc);

/**
 * The last completed ISO week (Monday..Sunday, UTC) as of `now`. The weekly cron fires Monday
 * 05:00 UTC (infra/cron.ts), so the current week would hold only a few hours of data.
 */
export function previousIsoWeek(now: dayjs.Dayjs): { startDate: string; endDate: string } {
  const lastWeek = now.utc().subtract(1, 'week');
  return {
    startDate: lastWeek.startOf('isoWeek').format('YYYY-MM-DD'),
    endDate: lastWeek.endOf('isoWeek').format('YYYY-MM-DD'),
  };
}

const contextToLogs = (context: Context) => ({
  requestId: context.awsRequestId ?? randomUUID(),
  functionName: context.functionName,
  functionVersion: context.functionVersion,
  stage: Resource.App.stage,
});

interface UserActivityReportEvent {
  reportType?: 'daily' | 'weekly';
  eventId: string;
  scheduledAt: string;
}

export async function handler(event: UserActivityReportEvent, context: Context) {
  const logger = new Logger().withMetadata(contextToLogs(context));
  const reportType = event.reportType || 'daily';
  const isWeeklyReport = reportType === 'weekly';

  if (Resource.App.stage !== 'production') {
    logger.log(`Skipping ${reportType} user activity report in non-production environment`);
    return { status: 'skipped', reason: 'non-production environment' };
  }

  let run: ActivityInsightsRun | undefined;
  try {
    if (
      typeof event.eventId !== 'string' ||
      !event.eventId.length ||
      event.eventId.length > 128 ||
      typeof event.scheduledAt !== 'string' ||
      !/^\d{4}-\d{2}-\d{2}T/.test(event.scheduledAt) ||
      !dayjs(event.scheduledAt).isValid()
    )
      throw new Error('Scheduled activity reports require the original event identity and time');
    const scheduledAt = dayjs(event.scheduledAt).utc();
    const remaining = context.getRemainingTimeInMillis();
    if (!Number.isFinite(remaining) || remaining <= 15_000) throw new Error('Activity report deadline exhausted');
    const deadlineAt = Date.now() + remaining;
    // Must stay above the maxTimeMS in CounterLogRepository.metricsByDate, or the socket closes first.
    await connectDB(Config.MONGODB_URI.replace('%STAGE%', Resource.App.stage), logger, { socketTimeoutMS: 150_000 });
    logger.log('Connected to database');

    let reportParams: { date: string; startDate?: string; endDate?: string };
    let displayDate: string;

    if (isWeeklyReport) {
      const { startDate, endDate } = previousIsoWeek(scheduledAt);

      reportParams = { date: startDate, startDate, endDate };
      displayDate = `${startDate} to ${endDate}`;
      logger.log('Generating weekly report for:', displayDate);
    } else {
      const today = scheduledAt.format('YYYY-MM-DD');
      reportParams = { date: today };
      displayDate = today;
      logger.log('Generating daily report for:', displayDate);
    }

    run = await ActivityInsightsRun.acquire(
      {
        executionId: event.eventId,
        reportType,
        startDate: reportParams.date,
        endDate: reportParams.endDate ?? reportParams.date,
      },
      { stage: Resource.App.stage, deadlineAt }
    );
    if (run.completed) return { status: 'success', reportType, date: displayDate };
    if (!run.result) {
      const report = await counterService.generateDailyReport(reportParams, {
        db: { counterLogs: counterLogRepository },
        logger,
        privacySubjectLimit: ACTIVITY_INSIGHTS_MAX_SUBJECTS,
      });

      if (!report) {
        logger.error('Failed to generate report - report is null');
        throw new Error('Report generation failed');
      }
      logger.log(`Generated ${reportType} report for:`, displayDate);

      await run.bindSubjects(report.privacySubjectIds);
      const formatMessage = (aiInsights: string | null): string => {
        let message: string;
        if (isWeeklyReport) {
          message = counterService.formatWeeklySlackMessage(process.env.APP_NAME || '', {
            weekStart: reportParams.startDate!,
            weekEnd: reportParams.endDate!,
            metrics: report.metrics || {},
            userActivity: report.userActivity || {
              totalUniqueUsers: 0,
              internalUsers: 0,
              externalUsers: 0,
              topUsers: [],
              topModels: [],
            },
            aiInsights,
            peakDay: report.peakDay,
            peakTime: report.peakTime,
            lastWeekPeakDay: report.lastWeekPeakDay,
            lastWeekPeakTime: report.lastWeekPeakTime,
            topOrganizations: report.topOrganizations,
            usageBySource: report.usageBySource,
          });
        } else {
          // Use APP_NAME (display brand), matching the weekly path above - NOT Resource.App.name,
          // which is the SST app slug and would leak the internal name into the report.
          message = counterService.formatCustomSlackMessage(process.env.APP_NAME || '', {
            ...report,
            aiInsights,
            date: reportParams.date,
            usageBySource: report.usageBySource,
            appUrl: process.env.APP_URL?.trim(),
          });
        }
        return message;
      };
      run.refreshProviderDeadline();
      try {
        const operationsModel = await OperationsModelService.getOperationsModel();
        const apiKey = await getEffectiveApiKeyByBackend('system', operationsModel.modelInfo.backend);

        // A null api key means a Bedrock model, which doesn't need one.
        await run.assertProviderReady();
        await counterService.generateAgnosticAiInsights(
          report,
          apiKey || '',
          operationsModel.modelInfo.backend,
          operationsModel.modelInfo.id,
          isWeeklyReport,
          {
            model: operationsModel.modelInfo,
            accounting: run.context,
            callKey: run.callKey,
            onGenerated: async content => {
              await run!.saveGenerated({
                message: formatMessage(content),
                displayDate,
                hasInsights: !!content,
                hadProviderCall: true,
              });
            },
          }
        );
        logger.log(
          'Generated AI insights using model:',
          operationsModel.modelInfo.id,
          'with backend:',
          operationsModel.modelInfo.backend
        );
      } catch (error) {
        if (isPlatformCompletionAccountingError(error)) throw error;
        logger.error('Failed to generate AI insights:', error);
      }

      if (!run.result) {
        await run.saveFallback({ message: formatMessage(null), displayDate, hasInsights: false });
      }
    }
    await run.assertDeliverable();
    const message = run.result!.message;

    // Resolve the Slack webhook URL from admin settings, falling back to config,
    // via the shared cached settings map (connectDB already established above).
    let slackWebhookUrl: string;
    try {
      const settings = await getSettingsMap({ adminSettings: adminSettingsRepository });
      slackWebhookUrl = resolveSlackWebhookUrl('SlackGeneralWebhookUrl', settings);
    } catch (error) {
      logger.error('Error fetching Slack webhook settings:', error);
      throw error;
    }

    if (!slackWebhookUrl) {
      logger.error('No SlackGeneralWebhookUrl / SlackDefaultWebhookUrl configured in admin settings or config');
      throw new Error('Slack webhook not configured');
    }

    try {
      await run.deliver(async () => {
        const response = await fetch(slackWebhookUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text: message }),
        });
        if (!response.ok) throw new Error(`Slack webhook responded with status ${response.status}`);
      });
      logger.log(`${reportType} Slack report sent successfully`);

      return { status: 'success', reportType, date: displayDate };
    } catch (error) {
      logger.error('Error posting report to Slack:', error);
      throw error;
    }
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    const stackTrace = error instanceof Error ? error.stack : 'No stack trace';
    logger.error(`Error in ${reportType} user activity report:`, { error: errorMessage, stack: stackTrace });
    if (run) {
      try {
        await run.retryable();
      } catch (receiptError) {
        logger.warn('Could not release activity report', { error: receiptError });
      }
    }
    throw error;
  }
}
