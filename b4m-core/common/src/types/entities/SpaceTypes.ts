import { IBaseRepository, IMongoDocument } from '.';

export type SpaceMemberRole = 'admin' | 'member';
export type SpaceJoinedVia = 'invite' | 'link' | 'domain';

export interface ISpaceMember {
  userId: string;
  role: SpaceMemberRole;
  joinedVia: SpaceJoinedVia;
  joinedAt: Date;
}

/** A user-owned group. The owner is `ownerUserId` and never a row in `members`. */
export interface ISpace {
  name: string;
  description?: string | null;
  ownerUserId: string;
  members: ISpaceMember[];
  /** Users an admin removed; a join link refuses them, a named invite clears the entry. */
  removedUserIds: string[];
  parentOrganizationId?: string | null;
  deletedAt?: Date | null;
}

export interface ISpaceDocument extends ISpace, IMongoDocument {}

export const MAX_OWNED_SPACES = 20;
export const SPACE_NAME_MAX = 80;
export const SPACE_DESCRIPTION_MAX = 500;
export const SPACE_CREATION_REQUIRES_PAID_STANDING_CODE = 'SPACE_CREATION_REQUIRES_PAID_STANDING';
export const SPACE_LIMIT_REACHED_CODE = 'SPACE_LIMIT_REACHED';

export interface AddSpaceMemberOptions {
  /** Most members the Space may hold, not counting the owner. */
  cap: number;
  /** Lift a prior admin removal (a named invite does; a join link does not). */
  clearRemoved: boolean;
}

export type SpaceSearchSort = 'createdAt' | 'name';

export interface SearchAllSpacesOptions {
  /** Matches the Space name, or any owner in `ownerUserIds` (resolved by the caller). */
  search?: string;
  ownerUserIds?: string[];
  page: number;
  limit: number;
  sort: SpaceSearchSort;
}

export interface ISpaceRepository extends IBaseRepository<ISpaceDocument> {
  findLiveById: (id: string) => Promise<ISpaceDocument | null>;
  listForUser: (userId: string) => Promise<ISpaceDocument[]>;
  /** Ids only of the live Spaces `userId` owns or belongs to. */
  findIdsForUser: (userId: string) => Promise<string[]>;
  /** Ids only of the live Spaces `userId` owns or holds an admin row in. */
  findIdsAdministeredBy: (userId: string) => Promise<string[]>;
  countOwned: (userId: string) => Promise<number>;
  /** Live Spaces whose parent organization is `organizationId`. */
  listLiveByParentOrganization: (
    organizationId: string,
    options?: { sortByName?: boolean; limit?: number }
  ) => Promise<ISpaceDocument[]>;
  /** Live Spaces where `userId` holds a member row that joined by domain. */
  listDomainJoinedForUser: (userId: string) => Promise<ISpaceDocument[]>;
  /** `null` when the Space is gone or full, or the user is the owner, a member, or blocked. */
  addMember: (spaceId: string, member: ISpaceMember, options: AddSpaceMemberOptions) => Promise<ISpaceDocument | null>;
  /**
   * With `actor`, the write itself requires the actor's current role: the owner, or an admin removing a
   * plain member. `null` when the Space is gone, the target is not removable, or that check fails.
   */
  removeMember: (
    spaceId: string,
    userId: string,
    options: { block: boolean; actor?: { userId: string; isOwner: boolean } }
  ) => Promise<ISpaceDocument | null>;
  setMemberRole: (spaceId: string, userId: string, role: SpaceMemberRole) => Promise<ISpaceDocument | null>;
  /** `null` unless `fromUserId` owns the Space and `toUserId` is one of its admins. */
  transferOwnership: (
    spaceId: string,
    fromUserId: string,
    toUserId: string,
    options: { clearParent: boolean }
  ) => Promise<ISpaceDocument | null>;
  updateDetails: (
    spaceId: string,
    details: { name?: string; description?: string | null; parentOrganizationId?: string | null }
  ) => Promise<ISpaceDocument | null>;
  softDelete: (spaceId: string, ownerUserId: string) => Promise<boolean>;
  /** Live Spaces across every owner, for the platform admin list. `createdAt` sorts newest first, `name` A to Z. */
  searchAll: (options: SearchAllSpacesOptions) => Promise<{ data: ISpaceDocument[]; total: number }>;
}

type SpaceAccessShape = Pick<ISpace, 'ownerUserId' | 'members'>;

export const isSpaceOwner = (userId: string, space: SpaceAccessShape): boolean => space.ownerUserId === userId;

export const isSpaceMember = (userId: string, space: SpaceAccessShape): boolean =>
  isSpaceOwner(userId, space) || space.members.some(m => m.userId === userId);

export const isSpaceManager = (userId: string, space: SpaceAccessShape): boolean =>
  isSpaceOwner(userId, space) || space.members.some(m => m.userId === userId && m.role === 'admin');

export const SPACE_AUDIT_ACTIONS = [
  'member.role_changed',
  'ownership.transferred',
  'member.invited',
  'member.invite_cancelled',
  'invite_link.created',
  'invite_link.revoked',
  'member.joined',
  'member.removed',
] as const;

export type SpaceAuditAction = (typeof SPACE_AUDIT_ACTIONS)[number];

export interface SpaceAuditEventInput {
  spaceId: string;
  actorUserId: string;
  action: SpaceAuditAction;
  targetUserId?: string;
  targetLinkId?: string;
  oldRole?: SpaceMemberRole;
  newRole?: SpaceMemberRole;
  metadata?: Record<string, string | number | boolean>;
}

export interface ISpaceAuditEvent extends SpaceAuditEventInput {
  id: string;
  createdAt: Date;
}

/** Append-only: there is deliberately no update or delete. */
export interface ISpaceAuditRepository {
  record: (event: SpaceAuditEventInput) => Promise<void>;
  /** Newest first. `limit` is capped at 200; `before` returns only events strictly after it in that order. */
  listBySpace: (
    spaceId: string,
    options: { limit: number; before?: { createdAt: Date; id: string } }
  ) => Promise<ISpaceAuditEvent[]>;
}
