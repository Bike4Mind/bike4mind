import '../../../registerMongoosePlugins';
import mongoose, { Model, Schema, model } from 'mongoose';

const ModelName = 'StatusCronHeartbeat';

export interface IStatusCronHeartbeatDoc {
  /** The scheduled job's name. */
  _id: string;
  lastStartedAt?: Date;
  lastSucceededAt?: Date;
  lastFailedAt?: Date;
  /** The error's class name, never its message. */
  lastErrorClass?: string;
}

interface IStatusCronHeartbeatModel extends Model<IStatusCronHeartbeatDoc> {}

const StatusCronHeartbeatSchema = new Schema<IStatusCronHeartbeatDoc>(
  {
    _id: { type: String },
    lastStartedAt: { type: Date },
    lastSucceededAt: { type: Date },
    lastFailedAt: { type: Date },
    lastErrorClass: { type: String },
  },
  { collection: 'statusCronHeartbeats' }
);

export const StatusCronHeartbeat: IStatusCronHeartbeatModel =
  (mongoose.models[ModelName] as IStatusCronHeartbeatModel) ||
  model<IStatusCronHeartbeatDoc, IStatusCronHeartbeatModel>(ModelName, StatusCronHeartbeatSchema);
