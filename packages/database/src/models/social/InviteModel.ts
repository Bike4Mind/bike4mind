import mongoose, { Model, model, PipelineStage, Schema } from 'mongoose';
import {
  IInviteDocument,
  IInviteModelAdapter,
  IInviteRepository,
  InviteType,
  PaginatedResponse,
} from '@bike4mind/common';
import { Permission } from '@bike4mind/common';
import User from '../auth/UserModel';
import BaseRepository from '@bike4mind/db-core';
import { NotFoundError } from '@bike4mind/common';
import { Logger } from '@bike4mind/observability';
import { convertPipelineForDocumentDB } from '../../utils/documentdb-compat';

export interface IInviteModel extends Model<IInviteDocument, {}>, IInviteModelAdapter {}

/** Escape regex metacharacters so a value matches literally inside a $regex. */
function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Build the pending-recipient match for a user's email. The email is matched
 * exactly and case-insensitively: the equality arm is index-friendly for the
 * common same-case hit, and the anchored, escaped $regex arm covers case
 * variants without letting email metacharacters (`.`, `+`) over-match a
 * different address. Expired invites are excluded (null also matches a missing expiresAt).
 */
function pendingEmailMatch(pendingEmail: string) {
  return {
    'recipients.pending': { $exists: true, $ne: [] },
    $and: [
      {
        $or: [
          { 'recipients.pending': pendingEmail },
          { 'recipients.pending': { $regex: `^${escapeRegExp(pendingEmail)}$`, $options: 'i' } },
        ],
      },
      { $or: [{ expiresAt: null }, { expiresAt: { $gt: new Date() } }] },
    ],
  };
}

const lowercased = (list: 'pending' | 'accepted') => ({
  $map: { input: { $ifNull: [`$recipients.${list}`, []] }, in: { $toLower: '$$this' } },
});

// A list that is not stored stays absent rather than becoming [].
const withoutEmail = (list: 'pending' | 'refused', email: string) => ({
  $cond: [
    { $isArray: `$recipients.${list}` },
    {
      $filter: {
        input: `$recipients.${list}`,
        cond: { $ne: [{ $toLower: '$$this' }, { $literal: email.toLowerCase() }] },
      },
    },
    `$recipients.${list}`,
  ],
});

export const InviteRecipientSchema: Schema<IInviteDocument['recipients']> = new Schema<IInviteDocument['recipients']>({
  pending: {
    type: [String],
    required: false,
  },
  accepted: {
    type: [String],
    default: [],
  },
  refused: {
    type: [String],
    default: [],
  },
});

export const InviteSchema: Schema<IInviteDocument> = new Schema<IInviteDocument>(
  {
    type: {
      type: String,
      enum: Object.values(InviteType),
      required: true,
    },
    documentId: {
      type: String,
      required: true,
    },
    description: {
      type: String,
      required: false,
    },
    recipients: {
      type: InviteRecipientSchema,
      required: false,
      default: {
        accepted: [],
        refused: [],
      },
    },
    name: {
      type: String,
      required: false,
    },
    username: {
      type: String,
      required: false,
    },
    // Who minted the invite, distinct from `username` (a display label, not an id).
    // Absent on invites created before this field existed; accept.ts falls back to
    // conservative behavior for those.
    inviterId: {
      type: String,
      required: false,
    },
    // See IBaseInvite.typedRecipients. `default: undefined` keeps it absent on legacy rows: a
    // Mongoose array path otherwise defaults to [], which would read as "typed nothing" and make
    // every legacy row look like a new one.
    typedRecipients: {
      type: [String],
      required: false,
      default: undefined,
    },
    // Names nobody by design (a redeemable share link), as opposed to a named invite whose
    // recipients did not resolve. Absent on invites created before this field existed.
    isLinkOnly: {
      type: Boolean,
      required: false,
    },
    // The share link's bearer secret (see IBaseInvite.token). Uniqueness is the data constraint that
    // makes it safe to resolve an invite by this field alone, but it is declared at the bottom of the
    // schema rather than here - see the index for why a plain `sparse` one would not do.
    token: {
      type: String,
      required: false,
    },
    // See IBaseInvite.allowedDomains. `default: undefined` so an unrestricted invite stores nothing.
    allowedDomains: {
      type: [String],
      required: false,
      default: undefined,
    },
    revokedAt: {
      type: Date,
      required: false,
      default: null,
    },
    accepted: {
      type: Number,
      required: true,
      default: 0,
    },
    remaining: {
      type: Number,
      required: true,
      default: 1,
    },
    expiresAt: {
      type: Date,
      required: false,
    },
    permissions: {
      type: [String],
      enum: Object.values(Permission),
      required: false,
    },
  },
  {
    timestamps: true,
    toJSON: {
      virtuals: true,
    },
    toObject: {
      virtuals: true,
    },
  }
);

InviteSchema.index({ documentId: 1, type: 1 }, { name: 'invite_document_type' });

// PARTIAL rather than sparse: DocumentDB honours `unique` on a sparse index but not the sparseness,
// so every legacy tokenless invite collides on the missing value and the second one fails to save.
// `$type: 'string'` (not `$exists`) also keeps an explicit null out of the constraint. Built by an
// `ensure-invite-token-index` migration, because autoIndex is off in the deployed environments.
InviteSchema.index(
  { token: 1 },
  { unique: true, partialFilterExpression: { token: { $type: 'string' } }, name: 'invite_token_unique' }
);

export const Invite =
  (mongoose.models.Invite as IInviteModel) ?? model<IInviteDocument, IInviteModel>('Invite', InviteSchema);

export class InviteRepository extends BaseRepository<IInviteDocument> implements IInviteRepository {
  constructor(private inviteModel: IInviteModel) {
    super(inviteModel);
    this.inviteModel = inviteModel;
  }

  async acceptRecipient(
    id: string,
    email: string,
    { allowRepeat = false }: { allowRepeat?: boolean } = {}
  ): Promise<IInviteDocument | null> {
    if (!mongoose.isObjectIdOrHexString(id)) return null;
    const lower = { $literal: email.toLowerCase() };
    // Re-checks the service's read-time gates in the write, so a double accept or a cancel that lands
    // between the read and this write cannot spend a slot. Pending is only required when the invite
    // is flagged named (`isLinkOnly: false`); legacy rows without the flag keep the service's check.
    const filter = {
      _id: id,
      remaining: { $gt: 0 },
      // A revoke landing after the service's read still refuses here; null also matches legacy rows.
      revokedAt: null,
      $expr: {
        $and: [
          // A repeatable link spends a slot per use, so the same address may accept it again.
          ...(allowRepeat ? [] : [{ $not: [{ $in: [lower, lowercased('accepted')] }] }]),
          { $or: [{ $ne: ['$isLinkOnly', false] }, { $in: [lower, lowercased('pending')] }] },
        ],
      },
    };
    return this.pipelineUpdate(filter, [
      {
        $set: {
          recipients: {
            $cond: [
              { $eq: [{ $type: '$recipients' }, 'object'] },
              {
                $mergeObjects: [
                  '$recipients',
                  {
                    pending: withoutEmail('pending', email),
                    refused: withoutEmail('refused', email),
                    accepted: allowRepeat
                      ? { $setUnion: [{ $ifNull: ['$recipients.accepted', []] }, [{ $literal: email }]] }
                      : { $concatArrays: [{ $ifNull: ['$recipients.accepted', []] }, [{ $literal: email }]] },
                  },
                ],
              },
              '$recipients',
            ],
          },
          accepted: { $add: [{ $ifNull: ['$accepted', 0] }, 1] },
          remaining: { $subtract: ['$remaining', 1] },
          updatedAt: '$$NOW',
        },
      },
    ]);
  }

  async refusePendingRecipient(id: string, email: string): Promise<IInviteDocument | null> {
    return this.updatePendingRecipient(id, email, [
      {
        $set: {
          'recipients.pending': withoutEmail('pending', email),
          'recipients.refused': { $concatArrays: [{ $ifNull: ['$recipients.refused', []] }, [{ $literal: email }]] },
          remaining: { $max: [0, { $subtract: ['$remaining', 1] }] },
          updatedAt: '$$NOW',
        },
      },
    ]);
  }

  async cancelPendingRecipient(id: string, email: string): Promise<IInviteDocument | null> {
    return this.updatePendingRecipient(id, email, [
      { $set: { 'recipients.pending': withoutEmail('pending', email), updatedAt: '$$NOW' } },
      {
        $set: {
          remaining: { $max: [0, { $min: [{ $subtract: ['$remaining', 1] }, { $size: '$recipients.pending' }] }] },
        },
      },
    ]);
  }

  async closeInvite(id: string): Promise<IInviteDocument | null> {
    if (!mongoose.isObjectIdOrHexString(id)) return null;
    return this.pipelineUpdate({ _id: id }, [
      {
        $set: {
          remaining: 0,
          recipients: {
            $cond: [
              { $eq: [{ $type: '$recipients' }, 'object'] },
              { $mergeObjects: ['$recipients', { pending: [] }] },
              '$recipients',
            ],
          },
          updatedAt: '$$NOW',
        },
      },
    ]);
  }

  async markRevoked(id: string): Promise<IInviteDocument | null> {
    if (!mongoose.isObjectIdOrHexString(id)) return null;
    return this.pipelineUpdate({ _id: id }, [
      { $set: { remaining: 0, revokedAt: { $ifNull: ['$revokedAt', '$$NOW'] }, updatedAt: '$$NOW' } },
    ]);
  }

  async revokeAllForDocument(documentId: string, type: InviteType): Promise<number> {
    const query = this.inviteModel.updateMany({ documentId, type, revokedAt: null }, [
      { $set: { remaining: 0, revokedAt: '$$NOW', updatedAt: '$$NOW' } },
    ]);
    if (this._txn) query.session(this._txn);
    const result = await query;
    return result.modifiedCount;
  }

  private async updatePendingRecipient(id: string, email: string, stages: Record<string, unknown>[]) {
    if (!mongoose.isObjectIdOrHexString(id)) return null;
    return this.pipelineUpdate(
      { _id: id, $expr: { $in: [{ $literal: email.toLowerCase() }, lowercased('pending')] } },
      stages
    );
  }

  private async pipelineUpdate(filter: Record<string, unknown>, stages: Record<string, unknown>[]) {
    const query = this.inviteModel.findOneAndUpdate(filter, stages as mongoose.UpdateWithAggregationPipeline, {
      new: true,
    });
    if (this._txn) query.session(this._txn);
    const result = await query;
    return (result?.toJSON() as IInviteDocument | undefined) ?? null;
  }

  async countPendingByUserId(userId: string): Promise<number> {
    const user = await User.findById(userId);
    if (!user) throw new NotFoundError(`User not found: ${userId}`);
    // recipients.pending holds invitee emails, so an emailless user can have no
    // pending invites addressed to them. Guard against a null/undefined/non-string
    // email - passing it as a $regex operand throws MongoServerError
    // "$regex has to be a string".
    const pendingEmail = typeof user.email === 'string' ? user.email.trim() : '';
    if (!pendingEmail) return 0;
    const result = await this.inviteModel.countDocuments(pendingEmailMatch(pendingEmail));
    return result;
  }

  /**
   * Resolve an invite by its share-link bearer token. The empty-string guard matters: `token` is a
   * sparse field, so querying it with '' (or any falsy value coerced to one) must not be allowed to
   * match a row that simply has no token.
   */
  async findByToken(token: string): Promise<IInviteDocument | null> {
    if (!token) return null;
    const result = await this.inviteModel.findOne({ token });
    return result ? (result.toJSON() as IInviteDocument) : null;
  }

  async findAllByDocumentId(documentId: string): Promise<IInviteDocument[]> {
    const result = await this.inviteModel.find({ documentId });

    return result.map(invite => invite.toJSON() as IInviteDocument);
  }

  /** A bounded keyset page; callers may request one extra row to detect another page. */
  async findPageByDocumentId(
    documentId: string,
    options: { type: InviteType; status?: 'pending' | 'accepted'; afterId?: string; limit: number; linkOnly?: boolean }
  ): Promise<IInviteDocument[]> {
    const { type, status, afterId, limit, linkOnly } = options;
    const invites = await this.inviteModel
      .find({
        documentId,
        type,
        ...(linkOnly !== undefined && { isLinkOnly: linkOnly }),
        ...(status !== undefined && { [`recipients.${status}.0`]: { $exists: true } }),
        ...(afterId !== undefined && { _id: { $gt: afterId } }),
      })
      .select(linkOnly ? { recipients: 0 } : {})
      .sort({ _id: 1 })
      .limit(limit);
    return invites.map(invite => invite.toJSON() as IInviteDocument);
  }

  async findAllByPendingUserIdOrEmail(
    userId: string,
    options?: { limit: number; page: number }
  ): Promise<IInviteDocument[]> {
    const pipeline = [];
    const user = await User.findById(userId);
    if (!user) throw new NotFoundError(`User not found: ${userId}`);
    // recipients.pending holds invitee emails, so an emailless user can have no
    // pending invites addressed to them. Guard against a null/undefined/non-string
    // email - passing it as a $regex operand throws MongoServerError
    // "$regex has to be a string".
    const pendingEmail = typeof user.email === 'string' ? user.email.trim() : '';
    if (!pendingEmail) return [];
    pipeline.push({
      $match: pendingEmailMatch(pendingEmail),
    });

    const types = [
      { type: InviteType.FabFile, collection: 'fabfiles' },
      { type: InviteType.Session, collection: 'sessionmodels' },
      { type: InviteType.Organization, collection: 'organizations' },
      { type: InviteType.Group, collection: 'groups' },
      { type: InviteType.Project, collection: 'projects' },
      { type: InviteType.Space, collection: 'spaces' },
    ];

    // Always convert documentId to ObjectId for all lookups. $convert, not $toObjectId: a single
    // invite whose documentId is not a valid ObjectId would make $toObjectId abort the whole
    // aggregation, whereas onError: null leaves that one invite unjoined.
    pipeline.push({
      $addFields: {
        documentObjectId: { $convert: { input: '$documentId', to: 'objectId', onError: null } },
      },
    });

    // Add all lookups using documentObjectId
    pipeline.push(
      ...types.map(type => ({
        $lookup: {
          from: type.collection,
          localField: 'documentObjectId',
          foreignField: '_id',
          as: type.collection,
        },
      }))
    );

    // Unwind document and projects
    pipeline.push(
      {
        $unwind: {
          path: '$document',
          preserveNullAndEmptyArrays: true,
        },
      },
      ...types.map(type => ({
        $unwind: {
          path: `$${type.collection}`,
          preserveNullAndEmptyArrays: true,
        },
      }))
    );

    // Project only the fields we need
    pipeline.push({
      $project: {
        _id: 1,
        type: 1,
        documentId: 1,
        remaining: 1,
        recipients: 1,
        isLinkOnly: 1,
        expiresAt: 1,
        accepted: 1,
        createdAt: 1,
        updatedAt: 1,
        username: '$username',
        description: 1,
        name: {
          $switch: {
            branches: [
              { case: { $eq: ['$type', InviteType.FabFile] }, then: '$fabfiles.fileName' },
              { case: { $eq: ['$type', InviteType.Session] }, then: '$sessionmodels.name' },
              { case: { $eq: ['$type', InviteType.Organization] }, then: '$organizations.name' },
              { case: { $eq: ['$type', InviteType.Group] }, then: '$groups.name' },
              { case: { $eq: ['$type', InviteType.Project] }, then: '$projects.name' },
              { case: { $eq: ['$type', InviteType.Space] }, then: '$spaces.name' },
            ],
            default: null,
          },
        },
      },
    });
    // Then, get the paginated results
    if (options) {
      const { limit, page } = options;
      const skip = (page - 1) * limit;
      // First, get the total count

      pipeline.push(
        ...[
          // Skip and limit for pagination
          {
            $skip: skip,
          },
          {
            $limit: limit,
          },
          // Sort by most recent first
          {
            $sort: { createdAt: -1 },
          },
        ]
      );
    }

    try {
      const convertedPipeline = convertPipelineForDocumentDB(pipeline);
      const result = await this.model.aggregate<IInviteDocument>(convertedPipeline as unknown as PipelineStage[]);
      const hydrated = result.map(r => this.inviteModel.hydrate(r).toObject());
      return hydrated;
    } catch (e) {
      Logger.error('Invite aggregate query failed', { error: e });
      return [];
    }
  }

  async searchInvites(
    query: Record<string, unknown>,
    limit: number,
    page: number
  ): Promise<PaginatedResponse<IInviteDocument>> {
    const results = await this.inviteModel
      .find(query)
      .skip(limit * (page - 1))
      .limit(limit + 1);

    const total = await this.inviteModel.countDocuments(query);

    return {
      data: results.map(r => r.toJSON() as IInviteDocument),
      meta: {
        currentPage: page,
        totalPages: Math.ceil(total / limit),
        total,
      },
    };
  }
}

export const inviteRepository = new InviteRepository(Invite);

export default Invite;
