import {
  canUpdateShareable,
  IFabFileDocument,
  IFabFileRepository,
  IOrganizationRepository,
  ISessionRepository,
  IUserDocument,
  assertSessionNotTemporary,
} from '@bike4mind/common';
import { ForbiddenError, NotFoundError, secureParameters } from '@bike4mind/utils';
import { z } from 'zod';
import { generateSignedUrl, type GetFabFileAdapter } from '../fabFileService/get';
import { assertContentPublicLinkPolicy } from './organizationPolicy';

const updateDocumentSharingSchema = z.object({
  id: z.string(),
  type: z.enum(['files', 'sessions']),
  isGlobalRead: z.boolean(),
  isGlobalWrite: z.boolean(),
});

type UpdateDocumentSharingParameters = z.infer<typeof updateDocumentSharingSchema>;

interface UpdateDocumentSharingAdapters {
  db: {
    sessions: Pick<ISessionRepository, 'shareable' | 'update'>;
    fabFiles: Pick<IFabFileRepository, 'shareable' | 'update'>;
    organizations: Pick<IOrganizationRepository, 'findById'>;
  };
  storage: GetFabFileAdapter['storage'];
}

/**
 * Updates the sharing flags on a shareable document (currently FabFile or Session).
 * Authorized at share level (`shareable.findShareAccessById`): these two flags publish the
 * document to every user on the instance, which is a re-share rather than an edit, so an
 * update-only sharee must not reach them. Changing isGlobalWrite (on or off) also needs update, so a
 * share-only sharee can neither hand out nor take away edit rights it does not hold. A file response carries a URL
 * signed on read, withheld for a file that is not image-serveable (held/blocked image).
 */
export const updateDocumentSharing = async (
  user: IUserDocument,
  parameters: UpdateDocumentSharingParameters,
  { db, storage }: UpdateDocumentSharingAdapters
) => {
  const { id, type, isGlobalRead, isGlobalWrite } = secureParameters(parameters, updateDocumentSharingSchema);

  const dbModel = type === 'files' ? db.fabFiles : db.sessions;

  const document = await dbModel.shareable.findShareAccessById(user, id);
  if (!document) throw new NotFoundError(`${type} not found for ${id}`);
  if (type === 'sessions') assertSessionNotTemporary(document as { retentionMode?: string }, 'share');

  // isGlobalWrite gives every user update rights, so only a caller who holds update may change it.
  if (isGlobalWrite !== !!document.isGlobalWrite && !canUpdateShareable(document, user.id, user.groups ?? [])) {
    throw new ForbiddenError('You need edit access to change who can edit this');
  }

  // FabFile carries no model-level policy hook (sessions do), so the org's public-link rule is applied here.
  if ((isGlobalRead && !document.isGlobalRead) || (isGlobalWrite && !document.isGlobalWrite)) {
    await assertContentPublicLinkPolicy(document, db.organizations);
  }

  // Targeted write: persist only the two sharing flags this endpoint owns, so the
  // stored fileUrl is left untouched. Branch per type so each concrete repo's
  // Partial<T> accepts the payload (no union cast).
  if (type === 'files') {
    await db.fabFiles.update({ id, isGlobalRead, isGlobalWrite });
  } else {
    await db.sessions.update({ id, isGlobalRead, isGlobalWrite });
  }

  // Re-read the persisted doc so the response reflects the post-write state (fresh
  // updatedAt), matching the re-read pattern the other consolidated fns use; fall back
  // to the pre-write doc if the re-read races to null.
  const persisted = (await dbModel.shareable.findShareAccessById(user, id)) ?? document;

  // findShareAccessById returns a hydrated Mongoose doc; normalize to a plain object
  // (per organizationService.update) so the response shape is correct and the field
  // strip below actually takes effect.
  const plain = (
    typeof (persisted as { toJSON?: unknown }).toJSON === 'function'
      ? (persisted as unknown as { toJSON: () => Record<string, unknown> }).toJSON()
      : persisted
  ) as Record<string, unknown>;

  // The two flags we just wrote are authoritative for the response, so set them
  // explicitly - this keeps the response correct even on the (unlikely) fallback path
  // where the re-read raced to null and `plain` is the un-mutated pre-write doc.
  plain.isGlobalRead = isGlobalRead;
  plain.isGlobalWrite = isGlobalWrite;

  if (type === 'files') {
    return generateSignedUrl(plain as unknown as IFabFileDocument, { storage });
  }

  return plain;
};
