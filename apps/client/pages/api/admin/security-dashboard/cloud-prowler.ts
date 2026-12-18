import type { Request, Response } from 'express';
import { adminApi } from '@server/middlewares/adminApi';
import { securityDashboardSnapshotRepository } from '@bike4mind/database';
import { resolveStage } from '@bike4mind/server-utils/security/resolveStage';
import { ApiKeyScope } from '@bike4mind/common';

const handler = adminApi<Request, Response>({
  adminPermissions: { GET: 'support:read' },
  requiredScopes: [ApiKeyScope.ADMIN],
}).get(async (req: Request, res: Response) => {
  const stage = resolveStage();
  const snapshot = await securityDashboardSnapshotRepository.findLatestByStageAndScanType(stage, 'cloud-prowler');

  // Return null when no Prowler snapshot exists yet - expected on new deployments
  return res.status(200).json(snapshot ?? null);
});

export const config = {
  api: {
    externalResolver: true,
  },
};

export default handler;
