import '../../../registerMongoosePlugins';
import mongoose, { Schema, type Model } from 'mongoose';

/** The four measurements that feed the one new-account spend alert. */
export const NEW_ACCOUNT_SPEND_SIGNALS = ['burst', 'hourlyPage', 'hourlyWarn', 'credits'] as const;
export type NewAccountSpendSignal = (typeof NEW_ACCOUNT_SPEND_SIGNALS)[number];

export type SpendSignalMark = { state: 'red' | 'clear'; at: Date };

export type SpendAlertMark = {
  /** One state change of one signal; a redelivery carries the same key. */
  key: string;
  /** When the signal changed state, not when Slack was posted. */
  at: Date;
  status: 'pending' | 'sent';
  /** A pending alert past this is treated as never posted. */
  leaseUntil: Date;
};

export type NewAccountSpendEvent = {
  startedAt: Date;
  signals: Partial<Record<NewAccountSpendSignal, SpendSignalMark>>;
  warn?: SpendAlertMark;
  page?: SpendAlertMark;
  /** Accounts behind the alerts already sent for this event. */
  accountIds: string[];
  /** The state change that posted the resolved line. */
  resolvedKey?: string;
};

type EventRecord = NewAccountSpendEvent & { _id: string; revision: number };

/** Each stage has its own database and tracks one event at a time, so one document is enough. */
const EVENT_ID = 'new-account-spend';
const OPERATION_TIMEOUT_MS = 2_000;

const signalMark = new Schema<SpendSignalMark>(
  { state: { type: String, enum: ['red', 'clear'], required: true }, at: { type: Date, required: true } },
  { _id: false }
);
const alertMark = new Schema<SpendAlertMark>(
  {
    key: { type: String, required: true },
    at: { type: Date, required: true },
    status: { type: String, enum: ['pending', 'sent'], required: true },
    leaseUntil: { type: Date, required: true },
  },
  { _id: false }
);
const schema = new Schema<EventRecord>(
  {
    _id: { type: String, required: true },
    revision: { type: Number, required: true },
    startedAt: { type: Date, required: true },
    signals: {
      type: new Schema(Object.fromEntries(NEW_ACCOUNT_SPEND_SIGNALS.map(signal => [signal, signalMark])), {
        _id: false,
      }),
      default: () => ({}),
    },
    warn: alertMark,
    page: alertMark,
    accountIds: { type: [String], default: [] },
    resolvedKey: String,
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
    const { startedAt, signals, warn, page, accountIds, resolvedKey, revision } = record;
    return {
      revision,
      event: { startedAt, signals: signals ?? {}, warn, page, accountIds: accountIds ?? [], resolvedKey },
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
