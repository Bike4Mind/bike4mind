import type { IDataLake } from '@bike4mind/common';

type SharedLakeShape = Pick<
  IDataLake,
  'isPublic' | 'organizationId' | 'requiredUserTag' | 'requiredEntitlement' | 'ownerKind'
>;
interface SharedLakeGrant {
  principalType: string;
  principalId: string;
}

/** Who besides its owner can read the lake, or null when nobody can. Shown to the owner as the audience. */
export type LakeAudience = 'public' | 'organization' | 'shared';

/**
 * The audience a file added to this lake reaches beyond `ownerId`: public, an organization, a tag or entitlement gate,
 * a platform lake, or an active access grant to any other principal. Read by the MCP-key add gate
 * (lakeFileConfirmation.ts), so a key adds to a lake others read only with its owner's approval.
 */
export function lakeAudience(
  lake: SharedLakeShape,
  grants: readonly SharedLakeGrant[],
  ownerId: string
): LakeAudience | null {
  if (lake.isPublic) return 'public';
  if (lake.organizationId) return 'organization';
  if (lake.requiredUserTag || lake.requiredEntitlement || lake.ownerKind === 'platform') return 'shared';
  if (grants.some(g => !(g.principalType === 'user' && g.principalId === ownerId))) return 'shared';
  return null;
}
