import type { PublishUser } from './checkScopePermission';
import { ownerHoldsPublication, type ControlledPublication } from './publicationControl';
import {
  checkAccessGate,
  checkOwnerOnlyRead,
  type AccessGateShape,
  type VisibilityContext,
  type VisibilityResult,
} from './checkVisibility';

/**
 * Publish - access gate for no-sign-in `/a/<shareToken>` links, sibling to
 * checkVisibility (which stays the pure visibility-enum/membership ladder). The
 * share token has already been resolved to this artifact by the caller, so for
 * Tier-1 link-public sharing possession of the token IS the read grant: this
 * returns ok even when `visibility !== 'public'`. An owner-only page still requires its owner.
 *
 * Tiers 2+3 (issue #383) layer the artifact's optional `accessGate` ON TOP of
 * token possession, through the same checkAccessGate the /p/* path uses:
 *  - passphrase: the caller verifies the per-artifact proof cookie (minted by
 *    POST /api/publish/gate/passphrase) and passes `ctx.passphraseVerified`;
 *    the raw passphrase never rides ordinary requests.
 *  - domain: requires `ctx.user` with a VERIFIED email whose host equals an
 *    allowlist entry or is a subdomain of it (entries are matched as stored).
 * Owner/admin always pass their own gate, the owner only while they still hold the page.
 */
export interface ShareGrantArtifact extends ControlledPublication {
  ownerOnly: boolean;
  accessGate?: AccessGateShape | null;
}

export type ShareGrantContext = VisibilityContext & {
  user?: PublishUser;
};

export async function checkShareGrant(artifact: ShareGrantArtifact, ctx: ShareGrantContext): Promise<VisibilityResult> {
  if (artifact.ownerOnly) return checkOwnerOnlyRead(artifact, ctx.user);
  const holdsIt = !!ctx.user?.id && (await ownerHoldsPublication(artifact, String(ctx.user.id)));
  return checkAccessGate(artifact.accessGate, holdsIt ? artifact.ownerId : '', ctx.user, ctx);
}
