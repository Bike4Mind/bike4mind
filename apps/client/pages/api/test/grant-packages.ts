import mongoose from 'mongoose';
import { z } from 'zod';
import { asyncHandler } from '@server/middlewares/asyncHandler';
import { baseApi } from '@server/middlewares/baseApi';
import { isE2EEnabled } from '@bike4mind/server-utils/utils/config';
import { isValidE2eTestSecret } from '@server/auth/e2eTestSecret';
import { grantPackageRepository, User } from '@bike4mind/database';

export const E2E_PACKAGE_NAME_PREFIX = 'E2E ';
const E2E_USER_EMAIL_SUFFIX = '-e2e@test.com';

const bodySchema = z.object({
  ids: z
    .array(z.string().refine(id => mongoose.isObjectIdOrHexString(id), 'not an ObjectId'))
    .min(1)
    .max(100),
});

type Outcome = 'deleted' | 'not_found' | 'not_e2e_name' | 'not_e2e_creator';

const handler = baseApi({ auth: false }).delete(
  asyncHandler(async (req, res) => {
    if (!isE2EEnabled()) {
      return res.status(403).json({ error: 'Grant package teardown is only available in development/preview' });
    }
    if (!isValidE2eTestSecret(req.headers['x-e2e-cleanup-secret'])) {
      return res.status(401).json({ error: 'Invalid cleanup secret' });
    }

    const parsed = bodySchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'Invalid request', details: parsed.error.issues });

    const results: Record<string, Outcome> = {};
    for (const id of new Set(parsed.data.ids)) {
      const pkg = await grantPackageRepository.findById(id);
      if (!pkg) {
        results[id] = 'not_found';
        continue;
      }
      if (!pkg.name.startsWith(E2E_PACKAGE_NAME_PREFIX)) {
        results[id] = 'not_e2e_name';
        continue;
      }
      const creator = mongoose.isObjectIdOrHexString(pkg.createdBy)
        ? await User.findById(pkg.createdBy, { email: 1 }).lean()
        : null;
      if (!creator?.email?.endsWith(E2E_USER_EMAIL_SUFFIX)) {
        results[id] = 'not_e2e_creator';
        continue;
      }
      results[id] = (await grantPackageRepository.deletePackageCascade(id)) ? 'deleted' : 'not_found';
    }

    return res.json({
      success: true,
      deleted: Object.values(results).filter(outcome => outcome === 'deleted').length,
      results,
    });
  })
);

export const config = {
  api: {
    externalResolver: true,
  },
};

export default handler;
