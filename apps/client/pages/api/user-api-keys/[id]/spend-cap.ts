import { userApiKeyRepository } from '@bike4mind/database/models/auth/UserApiKeyModel';
import {
  creditsSpentInPeriod,
  isExchangeKeyMetadata,
  monthlySpendPeriod,
  MonthlySpendCapInputSchema,
} from '@bike4mind/common';
import { asyncHandler } from '@server/middlewares/asyncHandler';
import { baseApi } from '@server/middlewares/baseApi';
import {
  BadRequestError,
  ForbiddenError,
  NotFoundError,
  parseOrBadRequest,
} from '@bike4mind/server-utils/utils/errors';

/**
 * PUT - set or clear (`null`) the monthly spend cap on one of the caller's own MCP keys.
 *
 * Session-only (jwtOnly): the cap bounds what a key can spend, so no API key, the capped one included, may
 * change it. Only the key's own minter can, and only on an MCP key (explicit scopes, not an OAuth exchange key:
 * those are re-minted per exchange, so their cap lives on the grant, PATCH /api/oauth/grants/[clientId]).
 * Enforcement: billing/keyMonthlySpendCap.ts.
 */
const handler = baseApi({ auth: 'jwtOnly' }).put(
  asyncHandler<{}, unknown, unknown, { id?: string }>(async (req, res) => {
    if (req.user.impersonatedBy) throw new ForbiddenError('Cannot change spend caps while impersonating a user.');
    const keyId = req.query.id;
    if (!keyId) throw new BadRequestError('Invalid key ID');
    const { monthlySpendCap } = parseOrBadRequest(MonthlySpendCapInputSchema, req.body);

    const key = await userApiKeyRepository.findByUserIdAndId(req.user.id, keyId);
    if (!key) throw new NotFoundError('API key not found');
    if (!key.explicitScopeOnly || isExchangeKeyMetadata(key.metadata)) {
      throw new BadRequestError('A monthly spend cap can be set only on an MCP key');
    }

    await userApiKeyRepository.setMonthlySpendCap(key.id, monthlySpendCap);
    req.logger.info('[KEY_SPEND] monthly spend cap set', { keyId: key.id, monthlySpendCap });

    return res.status(200).json({
      keyId: key.id,
      monthlySpendCap,
      monthSpentCredits: creditsSpentInPeriod(key.usage?.monthSpend, monthlySpendPeriod(new Date())),
    });
  })
);

export const config = {
  api: {
    externalResolver: true,
  },
};

export default handler;
