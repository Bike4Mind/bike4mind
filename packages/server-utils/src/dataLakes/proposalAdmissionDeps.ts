import {
  adminSettingsRepository,
  dataLakeAccessGrantRepository,
  dataLakeRepository,
  scopedSettingsRepository,
  organizationRepository,
} from '@bike4mind/database';
import { User } from '@bike4mind/database/auth';
import { FabFile } from '@bike4mind/database/content';
import { fabFilesService } from '@bike4mind/services';
import type { dataLakeService } from '@bike4mind/services';
import { PLATFORM_LAKES_SYSTEM_USER_ID, type AccessContext } from '@bike4mind/common';
import { getFilesStorage } from '../utils/storage/index';
import { lakeMembershipAuditDb } from './lakeMembershipAuditDb';

/**
 * Binds the acquisition queue's approval step to the ORDINARY URL ingestion door (#1671): the same
 * `createFabFileByUrl` the Slack link path uses, with the same storage adapters, so an approved
 * proposal lands exactly where a manually-added link would and is picked up by the same S3
 * ObjectCreated -> chunk -> vectorize pipeline. This is the "no side doors" requirement made
 * concrete - there is deliberately no path that writes a FabFile from the proposal's stored excerpt.
 *
 * Mirrors `server/slack/dataLakeIngestDeps.ts`; any change to the storage wiring there belongs here
 * too. Un-transactioned for the same reason that path is: `createFabFileByUrl` performs the outbound
 * fetch itself, so a transaction would hold a Mongo session open across a network round trip (and
 * would re-fetch an attacker-chosen URL on each retry). `deleteCreatedFile` is the compensating
 * action that pays for the missing rollback.
 *
 * SSRF is enforced inside `fetchAndParseURL` (`validateUrlForFetch` on every redirect hop), which
 * matters here as much as it does for Slack: a proposal's URL originates from a producer, not from
 * the human who approves it.
 *
 * INVARIANT: this adapter's authorization inputs must stay at least as wide as the review route's.
 * `createFabFile` re-gates the lake tag, so anything the route's manage check honors and this `db`
 * omits becomes a reviewer who is authorized to approve but cannot complete an approval. Both the
 * grant repo and `administeredOrgIds` below exist for that reason; the same shape is still missing
 * on the Slack link door (`server/slack/dataLakeIngestDeps.ts`), which is a live gap there.
 *
 * No `checkDuplicate` here, unlike the Slack link door (#2027) - deliberately, not a gap: this
 * candidate already passed through the acquisition queue's own dedup, keyed on canonical source
 * identity (`proposeDataLakeContent.ts`'s `canonicalSourceKey`), before a human ever approved it.
 * A second, content-hash-keyed check here would be redundant at best and could refuse an approval
 * the queue already decided was distinct. Since this door supplies no `checkDuplicate`,
 * `createFabFileByUrl` does not stamp `contentHash` on rows created here either - deliberately, not
 * just an absence of checking: `contentHash` also drives `unarchiveDataLake`'s hard-delete dedup
 * pass, and a proposal-admitted row should not be exposed to that on a text-hash collision it never
 * opted into.
 */
export function admitProposedSource(
  actor: AccessContext,
  params: dataLakeService.AdmitSourceParams
): Promise<dataLakeService.AdmittedFile> {
  return fabFilesService.createFabFileByUrl(
    // A platform lake's files belong to the platform principal, never to the person approving.
    params.platformLake ? PLATFORM_LAKES_SYSTEM_USER_ID : actor.userId,
    { url: params.url },
    {
      db: {
        adminSettings: adminSettingsRepository,
        fabFiles: FabFile,
        users: User,
        organizations: organizationRepository,
        // Required by createFabFile's tag gate: the lake meta-tag we stamp is permission-bearing,
        // so it is gated at the create door as well as at the review gate.
        dataLakes: dataLakeRepository,
        // Load-bearing, not defensive: without it `loadActiveLakeGrants` returns [] and that same
        // tag gate loses the curator and grant-transferred-owner rungs. Since the review route in
        // front of this IS grant-aware, omitting it made the write gate strictly narrower than the
        // authorization gate - so a curator passed the 403, had the proposal claimed to `approved`,
        // and was then refused the admission with a message retrying could never fix.
        dataLakeAccessGrants: dataLakeAccessGrantRepository,
        // Scoped-override store for the admission contract (#1680), on the same footing as the other
        // two doors. Absent, BOTH of the contract's per-scope reads fall back to platform-only: the
        // `EnforceLakeAdmission` lever loses every org/owner/lake override, and the gate's chunk-size
        // prediction stops matching what the chunker will do for a reviewer holding an owner-scoped
        // `DefaultChunkSize` - so content that violates the target can be admitted as compliant.
        scopedSettings: scopedSettingsRepository,
        ...lakeMembershipAuditDb,
      },
      storage: {
        upload: async (filepath, content, option) => {
          await getFilesStorage().upload(content, filepath, {
            ContentType: option?.ContentType || 'text/plain',
            ContentLength: option?.ContentLength || Buffer.byteLength(content),
          });
          return filepath;
        },
        generateSignedUrl: (filepath, expireInSeconds, type: 'get' | 'put' = 'get') =>
          getFilesStorage().getSignedUrl(filepath, type, { expiresIn: expireInSeconds }),
      },
      tags: params.tags,
      provenance: params.provenance,
      // The other half of the same problem: the grant repo restores the grant-derived rungs, but the
      // two ORG rungs need the actor's administered-org set, which `createFabFile` cannot derive from
      // a user document. Without this an org admin of the lake's org - the case that rung exists for,
      // so that org lakes survive their creator - is refused the write its role entitles it to.
      administeredOrgIds: actor.administeredOrgIds,
      deleteCreatedFile: (id: string) => FabFile.findByIdAndDelete(id),
      nameFile: fabFilesService.urlFileName,
      assertFinalUrl: params.assertFinalUrl,
      ...(params.platformLake && { storageExempt: true }),
    }
  );
}
