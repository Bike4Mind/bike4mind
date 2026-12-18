import { fabFileRepository } from '@bike4mind/database/models/content/FabFileModel';
import { userRepository } from '@bike4mind/database/models/auth/UserModel';
import { lakeAccessEventRepository } from '@bike4mind/database/models/ai/LakeAccessEventModel';
import { recordLakeAccessEvent } from '@bike4mind/services/dataLakeService/recordLakeAccessEvent';
import { listFabFiles } from '@bike4mind/services/fabFileService/list';
import { generateSignedUrl } from '@bike4mind/services/fabFileService/get';
import { adminBypassLakeIds, grantingLakes, resolveAccessibleLakes } from '@bike4mind/server-utils/dataLakes/index';
import { resolveAuditPrincipal } from '@bike4mind/server-utils/dataLakes/resolveAuditPrincipal';
import {
  fileContentUrl,
  signFabFileGet,
  type FabFileSignOptions,
} from '@bike4mind/server-utils/files/browserFileSigner';
import { holdsDataLakeReadScope } from '@bike4mind/server-utils/dataLakes/dataLakeScopes';
import { normalizeId } from '@bike4mind/utils/normalizeId';
import { adminSettingsRepository } from '@bike4mind/database/models/infra/ops/AdminSettingsModel';
import type { IFabFileDocument } from '@bike4mind/common';
import type { Request } from 'express';

const isObjectIdHex = (id: string) => /^[a-f0-9]{24}$/i.test(id);

/**
 * The files among `ids` the caller may read, each with a signed URL. Ids the caller cannot see, or
 * that do not exist, are simply absent. The caller bounds `ids`: every unmatched id costs DB work in
 * the data-lake fallback.
 *
 * Shared by the SPA-internal GET /api/files/byIds and the public GET /api/v1/files/by-ids, so the
 * two doors cannot authorize differently.
 * `browser` hands out the stable app URL (browserFileSigner.ts) instead of a raw S3 link.
 */
export async function listFilesByIds(req: Request, ids: string[], { browser = false }: { browser?: boolean } = {}) {
  const adapter = {
    db: { fabFiles: fabFileRepository, users: userRepository, adminSettings: adminSettingsRepository },
    storage: {
      generateSignedUrl: async (path: string, expireInSeconds: number, options?: FabFileSignOptions) => {
        return await signFabFileGet(path, expireInSeconds, options);
      },
      ...(browser && { contentUrl: fileContentUrl }),
    },
  };

  const results = await listFabFiles(req.user, { ids }, adapter);

  // Fallback for the ids the ACL list dropped: data-lake files are authorized by lake
  // tag/prefix, NOT by per-file ACL, so a shared lake's articles (owned by their curator)
  // vanish from a bulk lookup even though the caller may read them. This is the byIds twin
  // of the single-file fallback in files/[id] (#836); without it, hydrating a session whose
  // knowledgeIds point at lake files zeroes the workbench for every non-owner.
  //
  // The lakes are resolved ONCE and the candidates fetched in one $in query - a per-id lookup
  // helper would re-run lake resolution per miss, making bogus ids the most expensive input the
  // endpoint accepts.
  const found = new Set(results.map((f: IFabFileDocument) => f.id));
  const missing = ids.filter(id => isObjectIdHex(id) && !found.has(id));
  // The same lake read through /api/data-lakes/articles needs datalake:read, so a key scoped to
  // files alone must not reach lake files through this fallback either - mirrors the identical
  // gate in loadAccessibleFabFile's single-file fallback (files/[id]).
  if (missing.length > 0 && holdsDataLakeReadScope(req)) {
    const lakes = await resolveAccessibleLakes(req);
    if (lakes.length > 0) {
      const candidates: IFabFileDocument[] = await fabFileRepository.findAllInIds(missing);
      // grantingLakes is the SAME single-file authorization gate files/[id]'s fallback uses,
      // reused here for both the filter and the audit attribution below - a per-file result set
      // rather than a boolean, so a multi-lake batch can be attributed to the union of whichever
      // lake(s) actually granted each file, not just "granted or not."
      const accessibleGrants = candidates
        .filter(file => !file.deletedAt)
        .map(file => ({ file, grantors: grantingLakes(lakes, file.tags?.map(t => t.name) ?? []) }))
        .filter(({ grantors }) => grantors.length > 0);
      if (accessibleGrants.length > 0) {
        results.push(...(await Promise.all(accessibleGrants.map(({ file }) => generateSignedUrl(file, adapter)))));
        // One audit event for every lake-authorized file served here (twin of the files/[id] fallback);
        // strict for an admin-bypass read.
        const resolvedLakeIds = [...new Set(accessibleGrants.flatMap(({ grantors }) => grantors.map(l => l.id)))];
        const bypass = await adminBypassLakeIds(req, resolvedLakeIds);
        await recordLakeAccessEvent(
          lakeAccessEventRepository,
          {
            ...resolveAuditPrincipal(req.user, req.apiKeyInfo),
            organizationId: normalizeId(req.user.organizationId),
            resolvedLakeIds,
            fileIds: accessibleGrants.map(({ file }) => file.id),
            ...(bypass.length ? { adminBypassLakeIds: bypass } : {}),
            surface: 'data-lake-file-fallback',
          },
          req.logger,
          adminSettingsRepository
        );
      }
    }
  }

  return results;
}
