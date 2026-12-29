import '../../../registerMongoosePlugins';
import mongoose, { Schema, type Model } from 'mongoose';

/** The four measurements that feed the one new-account spend alert. */
export const NEW_ACCOUNT_SPEND_SIGNALS = ['burst', 'hourlyPage', 'hourlyWarn', 'credits'] as const;
export type NewAccountSpendSignal = (typeof NEW_ACCOUNT_SPEND_SIGNALS)[number];

export type SpendSignalMark = { state: 'red' | 'clear'; at: Date };

/** A message being posted. */
export type SpendPostClaim = {
  /** One state change of one signal; a redelivery carries the same key. */
  key: string;
  /** When the signal changed state, not when Slack was posted. */
  at: Date;
  /** Past this the post is treated as never made. */
  leaseUntil: Date;
};

/** What an amount measures: its unit and window. Amounts are comparable only when these match. */
export const SPEND_BASES = ['usd-5min', 'usd-hour', 'credits-hour'] as const;
export type SpendBasis = (typeof SPEND_BASES)[number];

export type LastReport = { basis: SpendBasis; amount: number; at: Date };

export type ReportedSpender = {
  userId: string;
  /** Made up a large part of an alert, in whichever unit that alert measured. */
  main: boolean;
  usd: number;
  credits: number;
  /** What the last alert that reported this account measured. `usd` and `credits` are the most of any alert. */
  last?: LastReport;
};

export type SentSpendAlert = {
  key: string;
  at: Date;
  /** What this alert, and earlier ones of its level in the event, reported per account. */
  reported: ReportedSpender[];
  /** Spending this alert could not put to an account. */
  unseenUsd: number;
};

export const NEW_ACCOUNT_SPEND_POSTS = ['warn', 'page', 'resolved'] as const;
export type NewAccountSpendPost = (typeof NEW_ACCOUNT_SPEND_POSTS)[number];

export type NewAccountSpendEvent = {
  startedAt: Date;
  signals: Partial<Record<NewAccountSpendSignal, SpendSignalMark>>;
  pending: Partial<Record<NewAccountSpendPost, SpendPostClaim>>;
  warn?: SentSpendAlert;
  page?: SentSpendAlert;
  /** The state change whose resolved line was posted. */
  resolvedKey?: string;
  /** An earlier event paged and ended before its resolved line was posted, so this one still owes it. */
  pageUnresolved?: boolean;
};

type EventRecord = NewAccountSpendEvent & { _id: string; revision: number };

/** Each stage has its own database and tracks one event at a time, so one document is enough. */
const EVENT_ID = 'new-account-spend';
const OPERATION_TIMEOUT_MS = 2_000;

const signalMark = new Schema<SpendSignalMark>(
  { state: { type: String, enum: ['red', 'clear'], required: true }, at: { type: Date, required: true } },
  { _id: false }
);
const postClaim = new Schema<SpendPostClaim>(
  {
    key: { type: String, required: true },
    at: { type: Date, required: true },
    leaseUntil: { type: Date, required: true },
  },
  { _id: false }
);
const lastReport = new Schema<LastReport>(
  {
    basis: { type: String, enum: SPEND_BASES, required: true },
    amount: { type: Number, required: true },
    at: { type: Date, required: true },
  },
  { _id: false }
);
const reportedSpender = new Schema<ReportedSpender>(
  {
    userId: { type: String, required: true },
    main: { type: Boolean, required: true },
    usd: { type: Number, required: true },
    credits: { type: Number, required: true },
    last: lastReport,
  },
  { _id: false }
);
const sentAlert = new Schema<SentSpendAlert>(
  {
    key: { type: String, required: true },
    at: { type: Date, required: true },
    reported: { type: [reportedSpender], default: [] },
    unseenUsd: { type: Number, default: 0 },
  },
  { _id: false }
);
const recordOf = (keys: readonly string[], value: Schema) => ({
  type: new Schema(Object.fromEntries(keys.map(key => [key, value])), { _id: false }),
  default: () => ({}),
});
const schema = new Schema<EventRecord>(
  {
    _id: { type: String, required: true },
    revision: { type: Number, required: true },
    startedAt: { type: Date, required: true },
    signals: recordOf(NEW_ACCOUNT_SPEND_SIGNALS, signalMark),
    pending: recordOf(NEW_ACCOUNT_SPEND_POSTS, postClaim),
    warn: sentAlert,
    page: sentAlert,
    resolvedKey: String,
    pageUnresolved: Boolean,
  },
  { collection: 'newaccountspendevent', minimize: false }
);

export const NewAccountSpendEventModel: Model<EventRecord> =
  (mongoose.models.NewAccountSpendEvent as Model<EventRecord> | undefined) ??
  mongoose.model<EventRecord>('NewAccountSpendEvent', schema);

export type StoredNewAccountSpendEvent = { revision: number; event: NewAccountSpendEvent };

export const newAccountSpendEventRepository = {
  async load(): Promise<StoredNewAccountSpendEvent | null> {
    const record = await NewAccountSpendEventModel.findById(EVENT_ID)
      .read('primary')
      .maxTimeMS(OPERATION_TIMEOUT_MS)
      .lean<EventRecord>();
    if (!record) return null;
    const { startedAt, signals, pending, warn, page, resolvedKey, pageUnresolved, revision } = record;
    return {
      revision,
      event: { startedAt, signals: signals ?? {}, pending: pending ?? {}, warn, page, resolvedKey, pageUnresolved },
    };
  },

  /** Writes only when nothing changed since `revision` was read (null: when no event exists yet). */
  async save(revision: number | null, input: NewAccountSpendEvent): Promise<boolean> {
    // The driver would write an undefined field as null.
    const event = Object.fromEntries(
      Object.entries(input).filter(([, value]) => value !== undefined)
    ) as NewAccountSpendEvent;
    if (revision === null) {
      try {
        await NewAccountSpendEventModel.create({ _id: EVENT_ID, revision: 1, ...event });
        return true;
      } catch (error) {
        if (typeof error === 'object' && error !== null && 'code' in error && error.code === 11000) return false;
        throw error;
      }
    }
    const result = await NewAccountSpendEventModel.replaceOne(
      { _id: EVENT_ID, revision },
      { revision: revision + 1, ...event },
      { maxTimeMS: OPERATION_TIMEOUT_MS }
    );
    return result.matchedCount === 1;
  },
};
