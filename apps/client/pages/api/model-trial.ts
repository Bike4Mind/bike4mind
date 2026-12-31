import type { ModelTrialResponse } from '@bike4mind/common';
import { getModelTrialOffer } from '@bike4mind/server-utils/billing/modelTrial';
import { baseApi } from '@server/middlewares/baseApi';

// SPA-only: whether to show the free-try offer. POST /api/v1/turns decides again when a try is sent.
const handler = baseApi({ auth: 'jwtOnly' }).get(async (req, res) => {
  const offer = await getModelTrialOffer({
    user: req.user,
    req,
    viaApiKey: Boolean(req.apiKeyInfo),
    logger: req.logger,
  });
  const body: ModelTrialResponse = { offer };
  res.setHeader('Cache-Control', 'private, no-store');
  return res.status(200).json(body);
});

export default handler;

export const config = {
  api: {
    externalResolver: true,
  },
};
