import type { Request, Response } from 'express';
import { ApiKeyScope } from '@bike4mind/common';
import { adminApi } from '@server/middlewares/adminApi';
import { securityDashboardSnapshotRepository, type ISecurityDashboardSnapshotDocument } from '@bike4mind/database';
import { resolveStage } from '@bike4mind/server-utils/security/resolveStage';
import {
  computeCategoryScoreAndCounts,
  computeDeterministicStatus,
} from '@bike4mind/server-utils/security/securityDashboardScoring';

export interface WebSecuritySnapshotResponse extends ISecurityDashboardSnapshotDocument {}

const handler = adminApi({
  adminPermissions: { GET: 'support:read' },
  requiredScopes: [ApiKeyScope.ADMIN],
}).get(async (req: Request, res: Response) => {
  const stage = resolveStage();
  const latest = await securityDashboardSnapshotRepository.findLatestByStageAndScanType(stage, 'web-owasp');

  if (!latest) {
    return res.status(404).json({ error: 'No website security scan has been recorded yet for this stage.' });
  }

  const { score, counts } = computeCategoryScoreAndCounts('web', latest.findings ?? []);
  const status = computeDeterministicStatus(counts, score);

  return res.status(200).json({
    ...latest,
    score,
    status,
  });
});

export default handler;

export const config = {
  api: {
    externalResolver: true,
  },
};
