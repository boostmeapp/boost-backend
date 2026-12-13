import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document } from 'mongoose';

/**
 * Active-user counts as they stood at the end of one UTC day.
 *
 * `lastActiveAt` on the user is overwritten by every later visit, so the
 * counts for a past day cannot be recomputed afterwards. This row is the only
 * record of them, which is what makes a trend possible.
 */
@Schema({
  timestamps: { createdAt: true, updatedAt: true },
  collection: 'activity_snapshots',
})
export class ActivitySnapshot extends Document {
  /** The UTC day the counts describe, as YYYY-MM-DD. */
  @Prop({ type: String, required: true })
  day: string;

  /** Active in the 24 hours up to the snapshot. */
  @Prop({ type: Number, required: true })
  dau: number;

  /** Active in the 7 days up to the snapshot. */
  @Prop({ type: Number, required: true })
  wau: number;

  /** Active in the 30 days up to the snapshot. */
  @Prop({ type: Number, required: true })
  mau: number;

  @Prop({ type: Number, required: true })
  totalUsers: number;

  createdAt: Date;
  updatedAt: Date;
}

export const ActivitySnapshotSchema =
  SchemaFactory.createForClass(ActivitySnapshot);

// One row per day is a correctness guarantee (a restart or a second instance
// must update, not duplicate), so this index is built in production too
// (autoIndex is off there by default).
ActivitySnapshotSchema.set('autoIndex', true);

ActivitySnapshotSchema.index({ day: 1 }, { unique: true });
