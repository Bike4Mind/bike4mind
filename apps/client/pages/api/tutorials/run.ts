import { baseApi } from '@server/middlewares/baseApi';
import { requireFeatureEnabled } from '@bike4mind/server-utils/middlewares/featureFlag';
import { CORE_TUTORIAL_SETTING, coreServiceFor } from '@bike4mind/server-utils/tutorials/core';
import { runRoute } from '@bike4mind/server-utils/tutorials/routes/index';
import { tutorialUsableModel } from '@server/tutorials/usableModel';

// jwtOnly: core tutorials are for signed-in browser sessions, never an API key.
const handler = runRoute({
  api: () => baseApi({ auth: 'jwtOnly' }),
  gates: [requireFeatureEnabled(CORE_TUTORIAL_SETTING)],
  bucket: 'tutorials/run',
  serviceFor: (req, action) => coreServiceFor(req, { usableModel: tutorialUsableModel(req, action) }),
});

export const config = {
  api: {
    externalResolver: true,
  },
};

export default handler;
