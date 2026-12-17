import { Request, Response } from 'express';
import { AdminSettings, withTransaction } from '@bike4mind/database';
import { adminApi } from '@server/middlewares/adminApi';
import { requireFullAdmin } from '@server/admin/models/requireFullAdmin';
import { recordAdminSettingChange } from '@bike4mind/server-utils/utils/adminSettingsAudit';
import {
  DEFAULT_OPERATIONS_SPEECH_MODEL,
  DEFAULT_OPERATIONS_TEXT_MODEL,
  OperationsModelService,
} from '@bike4mind/server-utils/services/operationsModelService';
import { DEFAULT_OPERATIONS_IMAGE_MODEL } from '@bike4mind/server-utils/utils/modelResolvers';
import { z } from 'zod';
import { ApiKeyScope, SETTINGS_PAGE_READ, SpeechToTextModels } from '@bike4mind/common';

const UpdateOperationsModelSchema = z.object({
  modelId: z.string(),
  imageModelId: z.string(),
  speechModelId: z.string(),
});

// The row lives outside the SettingKey registry (its value is an object), so IAdminSettings cannot type this filter.
const OPERATIONS_MODEL_FILTER: Record<string, unknown> = { settingName: 'operationsModel' };

const handler = adminApi({
  adminPermissions: { GET: SETTINGS_PAGE_READ, PUT: 'settings:manage' },
  requiredScopes: [ApiKeyScope.ADMIN],
})
  .get(async (req: Request, res: Response) => {
    try {
      const config = await OperationsModelService.getOperationsModelConfig();

      if (!config) {
        // Return default config
        return res.json({
          modelId: DEFAULT_OPERATIONS_TEXT_MODEL,
          imageModelId: DEFAULT_OPERATIONS_IMAGE_MODEL,
          speechModelId: DEFAULT_OPERATIONS_SPEECH_MODEL,
        });
      }

      return res.json(config);
    } catch (error) {
      req.logger.error('Error getting operations model config', { error });
      return res.status(500).json({
        error: 'Failed to get operations model configuration',
      });
    }
  })
  .put(async (req: Request, res: Response) => {
    // Ahead of the try, whose catch answers every error with a 500.
    requireFullAdmin(req);
    try {
      const config = UpdateOperationsModelSchema.parse(req.body);

      await withTransaction(async () => {
        const existing = await AdminSettings.findOne(OPERATIONS_MODEL_FILTER).lean();
        await OperationsModelService.updateOperationsModel(config);
        await recordAdminSettingChange(req, {
          settingName: 'operationsModel',
          before: existing?.settingValue ?? null,
          after: config,
        });
      });

      // Get speech model info from list for response
      const speechModels = [
        { id: SpeechToTextModels.WHISPER_1, name: 'Whisper-1' },
        { id: SpeechToTextModels.AWS_TRANSCRIBE, name: 'Amazon Transcribe' },
      ];

      const speechModelInfo = speechModels.find(m => m.id === config.speechModelId);

      try {
        // Test that the new configuration works
        const result = await OperationsModelService.getOperationsModel();

        return res.json({
          success: true,
          config,
          activeModel: {
            id: result.modelId,
            name: result.modelInfo.name,
            imageModelId: result.imageModelId ?? config.imageModelId,
            imageModelName: result.imageModelInfo?.name ?? config.imageModelId,
            speechModelId: config.speechModelId, // Use the saved config, not the result
            speechModelName: speechModelInfo?.name || config.speechModelId,
          },
        });
      } catch (error) {
        // Even if initialization fails, return the saved config
        req.logger.warn('Model initialization failed, but config was saved', { error });
        return res.json({
          success: true,
          config,
          activeModel: {
            id: config.modelId,
            name: config.modelId, // Fallback to ID if name not available
            imageModelId: config.imageModelId,
            imageModelName: config.imageModelId, // Fallback to ID if name not available
            speechModelId: config.speechModelId,
            speechModelName: speechModelInfo?.name || config.speechModelId,
          },
        });
      }
    } catch (error) {
      req.logger.error('Error updating operations model', { error });
      return res.status(500).json({
        error: 'Failed to update operations model configuration',
      });
    }
  });

export default handler;

export const config = {
  api: {
    externalResolver: true,
  },
};
