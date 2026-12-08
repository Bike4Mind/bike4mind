import { IBaseRepository } from './BaseTypes';
import { IMongoDocument } from './common';

export enum RegInviteStatusType {
  open = 'open',
  used = 'used',
  waiting = 'waiting',
}

export enum RegInviteSource {
  referral = 'referral',
  delegated = 'delegated',
}

export interface RegInviteUsageEntry {
  userId: string;
  usedAt: Date;
}

export type IRegistrationInvite = {
  status: RegInviteStatusType;
  code: string;
  userId: string; // sender id
  usedbyId?: undefined | string; // used by user id
  expiresAt?: undefined | Date; // if undefined, never expires
  used?: undefined | Date; // used date
  email?: undefined | string;
  title?: undefined | string;
  description?: undefined | string;
  source?: undefined | RegInviteSource; // set only on invites a user sent through the refer or delegated flow
  unlimitedUse?: boolean; // allow reuse until expiration
  usageHistory?: RegInviteUsageEntry[]; // record of each usage event
  tags?: string[];
  startingCredits?: number;
  startingStorage?: number;
  /** GrantPackage this code redeems; when set it supplies the credits, storage and tags. */
  grantPackageId?: string;
  /** Overrides the grant package's landing path for this invite; null or unset defers to the package. */
  landingPath?: string | null;
  /** Admin who sent a delegated invite on the inviter's behalf; `userId` stays the inviter of record. */
  sentByAdminId?: string;
  /** Set when the inviter cancelled the invite; the close itself is `used` plus `status: used`. */
  cancelledAt?: Date;
};

export interface IRegInviteDocument extends IRegistrationInvite, IMongoDocument {}

export interface IRegistrationInviteRepository extends IBaseRepository<IRegInviteDocument> {
  findByCode: (code: string) => Promise<IRegistrationInvite | null>;
  createMany: (invites: Omit<IRegInviteDocument, 'id'>[]) => Promise<IRegInviteDocument[]>;
  deleteByIds: (ids: string[]) => Promise<void>;
  reopenUnlessClosed: (inviteId: string) => Promise<void>;
  findAll: () => Promise<IRegInviteDocument[]>;
  formatRegInvites: (invites: Partial<IRegistrationInvite>, ids: string[]) => Promise<IRegInviteDocument[]>;
}
