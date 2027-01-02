import type { PublishVisibility } from '@bike4mind/common';
import { registrableDomain } from '@bike4mind/utils/registrableDomain';
import type { PublishUser } from './checkScopePermission';
import { ownerHoldsPublication, type ControlledPublication } from './publicationControl';

/**
 * Publish - shared visibility gate for a PublishedArtifact. One code path for
 * "may this caller VIEW this artifact", used by both the public viewer and the
 * annotation routes.
 *
 * Owner-only pages require the authenticated owner before any audience rule applies.
 *
 * Visibility ladder { private, project, organization, public }:
 *  - public          -> anyone, even anonymous
 *  - organization     -> members of the page's org: scopeId on the org tier, the recorded
 *                        organizationId on a user or project page (organizationAudience.ts)
 *  - project          -> project owner or member
 *  - private          -> owner / admin only
 *
 * A `public` artifact may additionally carry an `accessGate`:
 *  - passphrase -> anyone with the link who has presented the passphrase this
 *                  session (proof cookie -> ctx.passphraseVerified)
 *  - domain     -> logged-in viewers whose VERIFIED email domain is allowlisted
 * Owner/admin always pass their own gate.
 */

/** The minimal artifact shape the gate needs. */
export interface VisibilityCheckArtifact extends ControlledPublication {
  visibility: PublishVisibility;
  ownerOnly: boolean;
  /**
   * The org a user or project page is shared with at `organization` visibility. Required (explicit
   * `null` when absent) like `accessGate`, so a caller whose projection omits it fails to compile
   * rather than shutting org members out.
   */
  organizationId: string | null;
  /**
   * Gate on top of `public` - passphrase or verified-email-domain.
   * REQUIRED (explicit `null` when absent), NOT optional: an optional field let
   * a caller silently bypass the gate by not selecting it in its Mongoose
   * projection. Making it required forces every caller to load `accessGate` and
   * pass it, so a missing projection is a compile error, not a silent bypass.
   */
  accessGate: {
    kind: 'passphrase' | 'domain';
    allowedDomains?: string[];
  } | null;
}

/** Per-request facts the caller has already established (never raw secrets). */
export interface VisibilityContext {
  /** True when the request carried a valid passphrase-proof cookie for THIS artifact. */
  passphraseVerified?: boolean;
}

export type VisibilityResult =
  | {
      ok: true;
      /** On a DOMAIN-gate pass, the viewer's registrable email domain, so the
       *  caller can audit the view without a second User lookup. Absent for
       *  ungated / owner-admin / non-domain passes. */
      viewerEmailDomain?: string;
    }
  | {
      ok: false;
      status: 401 | 403;
      error: string;
      /** Set for gate denials so the serve route can render the right prompt
       *  (passphrase form) instead of a bare status. */
      reason?: 'passphrase' | 'domain';
    };

export async function checkOwnerOnlyRead(
  artifact: ControlledPublication,
  user: PublishUser | undefined
): Promise<VisibilityResult> {
  if (!user?.id) return { ok: false, status: 401, error: 'Authentication required' };
  if (await ownerHoldsPublication(artifact, String(user.id))) return { ok: true };
  return { ok: false, status: 403, error: 'Not authorized' };
}

export async function checkVisibility(
  artifact: VisibilityCheckArtifact,
  user: PublishUser | undefined,
  ctx: VisibilityContext = {}
): Promise<VisibilityResult> {
  if (artifact.ownerOnly) return checkOwnerOnlyRead(artifact, user);
  if (artifact.visibility === 'public') {
    // An owner who no longer holds the page (left its org) does not get the owner's gate bypass.
    const holdsIt = !!user?.id && (await ownerHoldsPublication(artifact, String(user.id)));
    return checkAccessGate(artifact.accessGate, holdsIt ? artifact.ownerId : '', user, ctx);
  }
  if (!user?.id) return { ok: false, status: 401, error: 'Authentication required' };
  if (user.isAdmin) return { ok: true };
  if (await ownerHoldsPublication(artifact, String(user.id))) return { ok: true };

  if (artifact.visibility === 'organization') {
    const orgId = artifact.tier === 'organization' ? artifact.scopeId : artifact.organizationId;
    if (orgId && user.organizationId && String(orgId) === String(user.organizationId)) return { ok: true };
    return { ok: false, status: 403, error: 'Not authorized for this organization' };
  }
  if (artifact.visibility === 'project') {
    const { Project } = await import('@bike4mind/database');
    // Membership rows store userId (sharingService pushShareable); path is users.userId, not users.id.
    const member = await Project.findOne({
      _id: artifact.scopeId,
      $or: [{ userId: String(user.id) }, { 'users.userId': String(user.id) }],
    })
      .select('_id')
      .lean<{ _id: unknown } | null>();
    if (member) return { ok: true };
    return { ok: false, status: 403, error: 'Not authorized for this project' };
  }
  // private (and any other non-public level) -> owner/admin only, already checked.
  return { ok: false, status: 403, error: 'Not authorized' };
}

/** The gate shape checkAccessGate enforces (matches the model's accessGate sub-doc). */
export interface AccessGateShape {
  kind: 'passphrase' | 'domain';
  allowedDomains?: string[];
}

/**
 * Enforce an artifact's optional access gate. Shared by BOTH share surfaces:
 * checkVisibility applies it on top of `visibility: 'public'` (/p/*), and
 * checkShareGrant applies it on top of token possession (/a/<shareToken>).
 * Owner/admin always pass their own gate.
 */
export async function checkAccessGate(
  gate: AccessGateShape | null | undefined,
  ownerId: string,
  user: PublishUser | undefined,
  ctx: VisibilityContext = {}
): Promise<VisibilityResult> {
  if (!gate) return { ok: true };
  // Owner/admin never gate themselves out of their own artifact.
  if (user?.id && (user.isAdmin || ownerId === String(user.id))) return { ok: true };

  if (gate.kind === 'passphrase') {
    if (ctx.passphraseVerified) return { ok: true };
    return { ok: false, status: 401, error: 'Passphrase required', reason: 'passphrase' };
  }
  // gate.kind === 'domain': requires login + a VERIFIED email on an allowlisted domain.
  if (!user?.id) {
    return { ok: false, status: 401, error: 'Authentication required', reason: 'domain' };
  }
  // Match an allowlist ENTRY as stored (exact host, or a subdomain of it) - NEVER
  // by reducing the entry to its registrable domain. Reducing the entry side would
  // collapse `acme.onmicrosoft.com` to the shared `onmicrosoft.com` and admit every
  // other tenant under it. The viewer side needs no reduction either: the subdomain
  // suffix already lets `mail.acme.com` in through an `acme.com` gate, while
  // `evilacme.com` / `acme.com.evil.io` still fail. Drop any entry that is not a
  // real registrable domain (a bare public/private suffix like co.uk / github.io)
  // so a legacy or misconfigured entry can't widen the gate; empty -> fail closed.
  const allowed = (gate.allowedDomains ?? [])
    .map(d => d.trim().toLowerCase())
    .filter(d => registrableDomain(d, { allowPrivateDomains: true }) !== null);
  if (allowed.length === 0) {
    return { ok: false, status: 403, error: 'Not authorized', reason: 'domain' };
  }
  const { User } = await import('@bike4mind/database');
  const viewer = await User.findById(String(user.id))
    .select('email emailVerified')
    .lean<{ email?: string; emailVerified?: boolean } | null>();
  const email = viewer?.email?.toLowerCase() ?? '';
  const viewerHost = email.includes('@') ? email.slice(email.lastIndexOf('@') + 1) : '';
  const hostMatches = !!viewerHost && allowed.some(e => viewerHost === e || viewerHost.endsWith(`.${e}`));
  // Only VERIFIED emails match (same rule as the entitlement domain grants).
  if (viewer?.emailVerified === true && hostMatches) {
    return { ok: true, viewerEmailDomain: registrableDomain(viewerHost) ?? viewerHost };
  }
  return {
    ok: false,
    status: 403,
    error: 'Your verified email domain is not authorized for this shared item',
    reason: 'domain',
  };
}
