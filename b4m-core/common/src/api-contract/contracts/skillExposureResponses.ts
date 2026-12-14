import { z } from 'zod';
import { ACCOUNT_SUSPENDED_ERROR_CODE, EXPOSURE_CEILING_EXCEEDED_ERROR_CODE } from '../../apiErrorCodes';
import { ScopeForbiddenErrorSchema } from '../../schemas/chat';
import { API_KEY_EXPOSURE_CEILINGS } from '../../types/entities/UserApiKeyTypes';

/**
 * The 403 of a skill or Skill Market write an API key's exposure ceiling refuses. Raised by
 * apps/client/server/skills/exposureCeiling.ts.
 */
export const SkillWriteForbiddenSchema = ScopeForbiddenErrorSchema.extend({
  errorCode: z.enum([ACCOUNT_SUSPENDED_ERROR_CODE, EXPOSURE_CEILING_EXCEEDED_ERROR_CODE]).optional(),
  exposure_ceiling: z
    .enum(API_KEY_EXPOSURE_CEILINGS)
    .optional()
    .describe('With `exposure_ceiling_exceeded`: the exposure ceiling of the API key that made the request.'),
  audience: z
    .enum(API_KEY_EXPOSURE_CEILINGS)
    .optional()
    .describe('With `exposure_ceiling_exceeded`: the widest audience the refused write would reach.'),
});

export const SKILL_EXPOSURE_403_NOTE =
  " A write that would let the skill reach people beyond the API key's exposure ceiling is refused " +
  '(`errorCode: exposure_ceiling_exceeded`, with `exposure_ceiling` and `audience`). Public and unlisted ' +
  'listings and skills shared with everyone count as `public`; Organization and Space listings, organization ' +
  'skills and skills shared with named people count as `organization`. Nothing is changed: do it in the app, or ' +
  'with a key whose ceiling is wide enough.';
