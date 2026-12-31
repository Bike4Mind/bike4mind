/**
 * Error `code` a bundle publish returns when its target slug is owned by another user.
 * Also read by the web client's derived-slug retry in `app/utils/publishApi.ts`.
 */
export { SLUG_OWNED_BY_OTHER } from '@bike4mind/common';

import { mayManagePublication, type ManagedPublication } from './publicationControl';

/**
 * Only someone who may manage the existing {tier, scopeId, slug} may republish it: the owner while
 * they hold it, an org content manager on the org tier, or an admin. An owner-only page accepts only its
 * owner. Checked at upload-url so a refused publish uploads nothing, and again at finalize.
 */
export function mayRepublishSlug(
  existing: ManagedPublication,
  user: { id: string; isAdmin?: boolean }
): Promise<boolean> {
  return mayManagePublication(existing, user);
}
