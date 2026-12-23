import '../../registerMongoosePlugins';
import { randomUUID } from 'node:crypto';
import mongoose, { Schema } from 'mongoose';
import { BadRequestError } from '@bike4mind/common';
import { withTransaction } from '@bike4mind/db-core';
import { lockRetentionCreator } from '../../utils/organizationRetention';

/**
 * A publish action an API key asked for above its exposure ceiling (or any unpublish), frozen until the
 * key's owner approves or declines it from a signed-in browser session. Written and executed by
 * apps/client/server/services/publish/exposureCeiling.ts and executeMcpConfirmation.ts.
 *
 * `expiresAt` is checked by every transition, so a lapsed action can never run; the row itself is purged
 * a week later by the TTL on `purgeAt`, which leaves the key time to poll the outcome.
 */

export const MCP_CONFIRMATION_OPERATIONS = [
  'finalize',
  'publishStored',
  'republishStored',
  'updateSettings',
  'createShareLink',
  'restore',
  'unpublish',
  'unpublishStored',
  'createComment',
  'updateComment',
  // Not a publish action: an MCP key's notebook delete, which always asks (sessionDeleteConfirmation.ts).
  'deleteSession',
  // An MCP key's agent run that names outbound tools, which the owner approves (agentRunConfirmation.ts).
  'startAgentExecution',
  // An MCP key's function delete, which always asks (functionDeleteConfirmation.ts).
  'deleteFunction',
  // An MCP key's add of a file to a lake it owns that others can read (lakeFileConfirmation.ts).
  'addDataLakeFile',
] as const;
export type McpConfirmationOperation = (typeof MCP_CONFIRMATION_OPERATIONS)[number];

export const MCP_CONFIRMATION_STATUSES = [
  'pending',
  'executing',
  'approved',
  'failed',
  'declined',
  'expired',
  'withdrawn',
] as const;
export type McpConfirmationStatus = (typeof MCP_CONFIRMATION_STATUSES)[number];

/** How long the owner has to answer, in ms. */
export const MCP_CONFIRMATION_TTL_MS = 60 * 60 * 1000;
/**
 * How long an approved action may stay `executing`, in ms. Well past any API request's timeout, so a row
 * still executing after it belongs to a request that died between claim and settle.
 */
export const MCP_CONFIRMATION_EXECUTION_BOUND_MS = 15 * 60 * 1000;
/** A failed action's `errorCode` when its request died mid-run: the replay may or may not have written. */
export const MCP_CONFIRMATION_OUTCOME_UNKNOWN = 'outcome_unknown';
const PURGE_AFTER_EXPIRY_MS = 7 * 24 * 60 * 60 * 1000;

export interface McpConfirmationSummary {
  title?: string;
  /** The item the action acts on inside `title`, such as the file a lake add adds. */
  subject?: string;
  from?: string;
  to: string;
  /** The organization an `organization`-visible page is shared with after the action, by name. */
  to_organization?: string;
  /** With `to_organization`: the organization it was shared with before, when that differs. */
  from_organization?: string;
}

export interface McpConfirmation {
  _id: string;
  userId: string;
  credentialKeyId: string;
  operation: McpConfirmationOperation;
  publicId: string | null;
  /** The parameters the action replays, and the page and draft state it must still match when it runs. */
  frozen: Record<string, unknown>;
  summary: McpConfirmationSummary;
  /** The publish allowance entry an upload already took for this action, handed back if it never runs. */
  allowanceActionId: string | null;
  status: McpConfirmationStatus;
  result: Record<string, unknown> | null;
  /** A failed action's machine-readable reason, from the error that stopped it; `error` is its message. */
  errorCode: string | null;
  error: string | null;
  expiresAt: Date;
  purgeAt: Date;
  decidedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

const schema = new Schema<McpConfirmation>(
  {
    _id: { type: String, default: () => randomUUID() },
    userId: { type: String, required: true },
    credentialKeyId: { type: String, required: true },
    operation: { type: String, enum: MCP_CONFIRMATION_OPERATIONS, required: true },
    publicId: { type: String, default: null },
    frozen: { type: Schema.Types.Mixed, required: true },
    summary: { type: Schema.Types.Mixed, required: true },
    allowanceActionId: { type: String, default: null },
    status: { type: String, enum: MCP_CONFIRMATION_STATUSES, default: 'pending' },
    result: { type: Schema.Types.Mixed, default: null },
    errorCode: { type: String, default: null },
    error: { type: String, default: null },
    expiresAt: { type: Date, required: true },
    purgeAt: { type: Date, required: true },
    decidedAt: { type: Date, default: null },
  },
  { timestamps: true, versionKey: false, minimize: false, collection: 'mcpconfirmations' }
);

schema.index({ purgeAt: 1 }, { expireAfterSeconds: 0 });
schema.index({ userId: 1, status: 1, createdAt: -1 });

export const McpConfirmationModel =
  (mongoose.models.McpConfirmation as mongoose.Model<McpConfirmation> | undefined) ??
  mongoose.model<McpConfirmation>('McpConfirmation', schema);

export type NewMcpConfirmation = Pick<
  McpConfirmation,
  'userId' | 'credentialKeyId' | 'operation' | 'publicId' | 'frozen' | 'summary'
> & { allowanceActionId?: string | null };

/** Who may withdraw: the key that asked, or the owner's session. */
export type McpConfirmationWithdrawer = { credentialKeyId: string } | { userId: string };

const live = (now: Date) => ({ status: 'pending' as const, expiresAt: { $gt: now } });

export const mcpConfirmationRepository = {
  async create(input: NewMcpConfirmation, now: Date = new Date()): Promise<McpConfirmation> {
    const expiresAt = new Date(now.getTime() + MCP_CONFIRMATION_TTL_MS);
    // The creator fence accepts ObjectId spelling variants; persist its canonical erasure key too.
    const userId = input.userId.toLowerCase();
    return withTransaction(async session => {
      if (!(await lockRetentionCreator(userId, session))) {
        throw new BadRequestError('The account is unavailable');
      }
      const [doc] = await McpConfirmationModel.create(
        [
          {
            ...input,
            userId,
            allowanceActionId: input.allowanceActionId ?? null,
            expiresAt,
            purgeAt: new Date(expiresAt.getTime() + PURGE_AFTER_EXPIRY_MS),
          },
        ],
        { session }
      );
      return doc.toObject();
    });
  },

  async findById(id: string): Promise<McpConfirmation | null> {
    return McpConfirmationModel.findById(id).lean<McpConfirmation>();
  },

  /** The single claim before execution: only one caller moves a live action owned by `userId` to `executing`. */
  async claim(id: string, userId: string, now: Date = new Date()): Promise<McpConfirmation | null> {
    return McpConfirmationModel.findOneAndUpdate(
      { _id: id, userId, ...live(now) },
      { $set: { status: 'executing', decidedAt: now } },
      { returnDocument: 'after', runValidators: true }
    ).lean<McpConfirmation>();
  },

  /** Records the outcome of a claimed action. */
  async settle(
    id: string,
    outcome:
      | { status: 'approved'; result: Record<string, unknown> }
      | { status: 'failed'; errorCode: string | null; error: string }
  ): Promise<void> {
    await McpConfirmationModel.updateOne({ _id: id, status: 'executing' }, { $set: outcome }, { runValidators: true });
  },

  async decline(id: string, userId: string, now: Date = new Date()): Promise<McpConfirmation | null> {
    return McpConfirmationModel.findOneAndUpdate(
      { _id: id, userId, ...live(now) },
      { $set: { status: 'declined', decidedAt: now } },
      { returnDocument: 'after', runValidators: true }
    ).lean<McpConfirmation>();
  },

  async withdraw(id: string, by: McpConfirmationWithdrawer, now: Date = new Date()): Promise<McpConfirmation | null> {
    return McpConfirmationModel.findOneAndUpdate(
      { _id: id, ...by, ...live(now) },
      { $set: { status: 'withdrawn', decidedAt: now } },
      { returnDocument: 'after', runValidators: true }
    ).lean<McpConfirmation>();
  },

  /**
   * Fails an action left `executing` past {@link MCP_CONFIRMATION_EXECUTION_BOUND_MS} with an unknown outcome.
   * Resolves to the row only for the one caller whose update won.
   */
  async failIfStuck(id: string, now: Date = new Date()): Promise<McpConfirmation | null> {
    return McpConfirmationModel.findOneAndUpdate(
      {
        _id: id,
        status: 'executing',
        decidedAt: { $lte: new Date(now.getTime() - MCP_CONFIRMATION_EXECUTION_BOUND_MS) },
      },
      {
        $set: {
          status: 'failed',
          errorCode: MCP_CONFIRMATION_OUTCOME_UNKNOWN,
          error: 'The action was interrupted; it may or may not have run',
        },
      },
      { returnDocument: 'after', runValidators: true }
    ).lean<McpConfirmation>();
  },

  /**
   * True when another of the user's actions holding the same allowance entry may still run, runs, ran or may
   * have run, so that entry pays for it and must not be handed back. Whichever sibling settles last without
   * running returns it.
   */
  async allowanceInUse(
    userId: string,
    allowanceActionId: string,
    exceptId: string,
    now: Date = new Date()
  ): Promise<boolean> {
    const used = await McpConfirmationModel.exists({
      userId,
      allowanceActionId,
      $or: [live(now), { status: { $in: ['executing', 'approved'] } }, { errorCode: MCP_CONFIRMATION_OUTCOME_UNKNOWN }],
      _id: { $ne: exceptId },
    });
    return used !== null;
  },

  /** Marks a lapsed pending action expired. Resolves to the row only for the one caller whose update won. */
  async expireIfDue(id: string, now: Date = new Date()): Promise<McpConfirmation | null> {
    return McpConfirmationModel.findOneAndUpdate(
      { _id: id, status: 'pending', expiresAt: { $lte: now } },
      { $set: { status: 'expired' } },
      { returnDocument: 'after', runValidators: true }
    ).lean<McpConfirmation>();
  },
};
