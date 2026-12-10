import '../../../registerMongoosePlugins';
import mongoose, { Model, Schema, model } from 'mongoose';
import { DISPLAY_STATES, type DisplayState } from '@bike4mind/common/status';

const ModelName = 'StatusProbeState';

export interface IStatusProbeStateDoc {
  probeKey: string;
  componentKey: string;
  state: DisplayState;
  fails: number;
  degradeds: number;
  passes: number;
  lastResultAt: Date;
  lastRunScheduledAt: Date;
  lastChangeAt: Date;
  lastErrorClass?: string;
  /** Latest integration health row this probe has consumed, so the same row never counts twice. */
  lastRowId?: string;
  /** Set by the server status probe while the deployment shows its offline page. */
  pageNotice?: 'offline';
  /** External products only: child checks from the latest reading of the product's status endpoint. */
  checks?: { name: string; state: DisplayState }[];
  /** External products only: the settled state hidden behind an `unknown` reading. */
  heldState?: DisplayState;
}

interface IStatusProbeStateModel extends Model<IStatusProbeStateDoc> {}

const StatusProbeStateSchema = new Schema<IStatusProbeStateDoc>(
  {
    probeKey: { type: String, required: true },
    componentKey: { type: String, required: true },
    state: { type: String, enum: DISPLAY_STATES, required: true },
    fails: { type: Number, required: true, default: 0 },
    degradeds: { type: Number, required: true, default: 0 },
    passes: { type: Number, required: true, default: 0 },
    lastResultAt: { type: Date, required: true },
    lastRunScheduledAt: { type: Date, required: true },
    lastChangeAt: { type: Date, required: true },
    lastErrorClass: { type: String },
    lastRowId: { type: String },
    pageNotice: { type: String, enum: ['offline'] },
    heldState: { type: String, enum: DISPLAY_STATES },
    checks: {
      type: [
        new Schema(
          { name: { type: String, required: true }, state: { type: String, enum: DISPLAY_STATES, required: true } },
          { _id: false }
        ),
      ],
      default: undefined,
    },
  },
  { collection: 'statusProbeStates' }
);

// Unique index is built by the status-page-indexes migration.
StatusProbeStateSchema.index({ probeKey: 1 }, { unique: true });

export const StatusProbeState: IStatusProbeStateModel =
  (mongoose.models[ModelName] as IStatusProbeStateModel) ||
  model<IStatusProbeStateDoc, IStatusProbeStateModel>(ModelName, StatusProbeStateSchema);
