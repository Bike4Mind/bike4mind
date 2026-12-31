/**
 * The caller's live Space memberships for one request, resolved server-side
 * (packages/server-utils/src/auth/spaceReach.ts). Read paths that opt in consult it through the
 * shareable read arms; a user without it has no Space reach, so every other path fails closed.
 */
export type SpaceReach = {
  spaceIds: string[];
  /** Orgs the caller belongs to; a Space share on an org notebook counts only inside its org. */
  organizationIds: string[];
};

// Symbol.for, as in orgApiKeyReach.ts: separately bundled copies of this module must agree.
const SPACE_REACH = Symbol.for('bike4mind.spaceReach');

/** Non-enumerable, so save(), toJSON() and any copy of the user drop it. */
export function attachSpaceReach<T extends object>(user: T, reach: SpaceReach): T {
  Object.defineProperty(user, SPACE_REACH, { value: reach, configurable: true, enumerable: false });
  return user;
}

export function spaceReachOf(user: object | null | undefined): SpaceReach | undefined {
  if (!user) return undefined;
  const reach: unknown = Reflect.get(user, SPACE_REACH);
  return reach && typeof reach === 'object' ? (reach as SpaceReach) : undefined;
}

/**
 * The Mongo condition a Space share satisfies for this user, or undefined without reach. Shared by
 * SharableDocumentModel's read arms and the CASL Session read rule so the two cannot drift.
 */
export function spaceShareReadCondition(user: object): Record<string, unknown> | undefined {
  const reach = spaceReachOf(user);
  if (!reach?.spaceIds.length) return undefined;
  return {
    spaces: { $elemMatch: { spaceId: { $in: reach.spaceIds }, permissions: 'read' } },
    organizationId: { $in: [null, ...reach.organizationIds] },
  };
}

/** In-memory twin of spaceShareReadCondition for an already-loaded document. */
export function spaceShareGrantsRead(
  doc: {
    spaces?: readonly { spaceId: string; permissions?: readonly string[] | null }[] | null;
    organizationId?: string | null;
  },
  user: object
): boolean {
  const reach = spaceReachOf(user);
  if (!reach?.spaceIds.length || !doc.spaces?.length) return false;
  if (doc.organizationId && !reach.organizationIds.includes(doc.organizationId)) return false;
  return doc.spaces.some(row => reach.spaceIds.includes(row.spaceId) && (row.permissions ?? []).includes('read'));
}
