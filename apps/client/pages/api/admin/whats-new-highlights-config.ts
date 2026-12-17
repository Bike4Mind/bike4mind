import { Request, Response } from 'express';
import { ApiKeyScope } from '@bike4mind/common';
import { adminApi } from '@server/middlewares/adminApi';
import { rateLimit } from '@bike4mind/server-utils/middlewares/rateLimit';
import { AdminSettings } from '@bike4mind/database';
import { z } from 'zod';
import { validateHighlightsTemplate } from '@bike4mind/server-utils/whatsNew/whatsNewHighlights.prompt';
import { recordAdminActionFromRequest } from '@bike4mind/server-utils/utils/adminAudit';
import { diffSettingChanges } from '@bike4mind/server-utils/utils/adminSettingsAudit';

// Rate limiting constants
const ADMIN_CONFIG_RATE_LIMIT = 10; // requests per minute
const ONE_MINUTE_MS = 60 * 1000;

const SETTING_NAME = 'whatsNewHighlightsConfig';
// The row lives outside the SettingKey registry (its value is an object), so IAdminSettings cannot type this filter.
const SETTING_FILTER: Record<string, unknown> = { settingName: SETTING_NAME };

// Slack ID validation patterns
// Channel IDs start with C (public) or D (DM) followed by alphanumeric
const SLACK_CHANNEL_ID_REGEX = /^[CD][A-Z0-9]{8,}$/;
// Team IDs start with T followed by alphanumeric
const SLACK_TEAM_ID_REGEX = /^T[A-Z0-9]{8,}$/;

// Prompt template max length (10KB should be plenty for a prompt)
const MAX_PROMPT_LENGTH = 10000;

// Schema for highlights configuration
const HighlightsConfigSchema = z.object({
  enabled: z.boolean(),
  slackChannelId: z
    .string()
    .regex(SLACK_CHANNEL_ID_REGEX, 'Invalid Slack channel ID format (should start with C or D)')
    .optional()
    .or(z.literal('')),
  slackTeamId: z
    .string()
    .regex(SLACK_TEAM_ID_REGEX, 'Invalid Slack team ID format (should start with T)')
    .optional()
    .or(z.literal('')),
  llmModel: z.string().optional(),
  promptTemplate: z
    .string()
    .max(MAX_PROMPT_LENGTH, `Prompt template must be ${MAX_PROMPT_LENGTH} characters or less`)
    .optional()
    .or(z.literal('')),
  attachMarkdownFile: z.boolean().optional(),
});

const handler = adminApi({
  adminPermissions: { GET: 'settings:manage', PUT: 'settings:manage' },
  requiredScopes: [ApiKeyScope.ADMIN],
})
  .use(rateLimit({ limit: ADMIN_CONFIG_RATE_LIMIT, windowMs: ONE_MINUTE_MS }))
  .get(async (req: Request, res: Response) => {
    try {
      const setting = await AdminSettings.findOne(SETTING_FILTER);
      const config = setting?.settingValue || {
        enabled: false,
        slackChannelId: null,
        slackTeamId: null,
        llmModel: null,
        promptTemplate: null,
        attachMarkdownFile: true,
        lastRunAt: null,
        lastStatus: null,
        lastHighlights: null,
      };

      return res.json(config);
    } catch (error) {
      req.logger.error('Error getting highlights config', { error });
      return res.status(500).json({
        error: 'Failed to get highlights configuration',
      });
    }
  })
  .put(async (req: Request, res: Response) => {
    try {
      // Validate configuration with Zod schema
      const config = HighlightsConfigSchema.parse(req.body);

      // Validate custom prompt template for security (injection patterns, invalid variables)
      if (config.promptTemplate && config.promptTemplate.trim().length > 0) {
        const templateValidation = validateHighlightsTemplate(config.promptTemplate);
        if (!templateValidation.isValid) {
          return res.status(400).json({
            error: 'Invalid prompt template',
            details: templateValidation.errors,
          });
        }
      }

      // Validate that Slack channel and team are both set if enabled
      if (config.enabled && (!config.slackChannelId || !config.slackTeamId)) {
        return res.status(400).json({
          error: 'Slack channel and team must be configured when highlights are enabled',
        });
      }

      // Get existing setting to preserve other fields
      const existing = await AdminSettings.findOne(SETTING_FILTER);
      const existingValue = (existing?.settingValue as unknown as Record<string, unknown>) || {};

      // Update the configuration
      await AdminSettings.findOneAndUpdate(
        SETTING_FILTER,
        {
          $set: {
            settingValue: {
              ...existingValue,
              ...config,
              updatedAt: new Date().toISOString(),
              updatedBy: req.user.id,
            },
          },
        },
        { upsert: true }
      );

      // The stored value also carries bookkeeping (updatedAt, lastRunAt, ...); only the admin's fields are diffed.
      const before = Object.fromEntries(Object.keys(config).map(key => [key, existingValue[key]]));
      await recordAdminActionFromRequest(req, {
        action: 'settings.whats_new.updated',
        target: { kind: 'settings', id: SETTING_NAME, displayName: "What's New highlights configuration" },
        summary: 'updated the highlights configuration',
        changes: diffSettingChanges('highlightsConfig', before, config),
      });

      return res.json({
        success: true,
        config,
      });
    } catch (error) {
      req.logger.error('Error updating highlights config', { error });

      // Check if it's a Zod validation error
      if (error && typeof error === 'object' && 'issues' in error) {
        const zodError = error as { issues: Array<{ path: (string | number)[]; message: string }> };
        const validationErrors = zodError.issues.map(issue => {
          const field = issue.path.join('.');
          return field ? `${field}: ${issue.message}` : issue.message;
        });

        return res.status(400).json({
          error: 'Invalid configuration',
          details: validationErrors,
        });
      }

      return res.status(500).json({
        error: 'Failed to update highlights configuration',
      });
    }
  });

export default handler;

export const config = {
  api: {
    externalResolver: true,
  },
};
