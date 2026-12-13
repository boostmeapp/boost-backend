import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document, Types } from 'mongoose';

export enum BroadcastAudience {
  /** Every user who is not banned or deactivated. */
  All = 'all',
  /** Admin accounts only — a safe rehearsal for a real broadcast. */
  Admins = 'admins',
}

export enum BroadcastStatus {
  Queued = 'queued',
  Sending = 'sending',
  Completed = 'completed',
  Failed = 'failed',
  Cancelled = 'cancelled',
}

/** A broadcast that still has messages to deliver. */
export const ACTIVE_BROADCAST_STATUSES = [
  BroadcastStatus.Queued,
  BroadcastStatus.Sending,
];

/**
 * One message an admin sent to many users.
 *
 * Each recipient gets their own chat message (tagged with this document's id
 * as `adminBroadcastId`); this row is the record of the send and of how far
 * it has got, so an interrupted delivery can pick up where it stopped.
 */
@Schema({ timestamps: true, collection: 'admin_broadcasts' })
export class AdminBroadcast extends Document {
  @Prop({ type: String, required: true })
  text: string;

  @Prop({
    type: String,
    enum: Object.values(BroadcastAudience),
    required: true,
  })
  audience: BroadcastAudience;

  /** The admin who sent it. Their account is the sender of every copy. */
  @Prop({ type: Types.ObjectId, ref: 'User', required: true })
  sentBy: Types.ObjectId;

  @Prop({
    type: String,
    enum: Object.values(BroadcastStatus),
    default: BroadcastStatus.Queued,
  })
  status: BroadcastStatus;

  /** Recipients counted when the broadcast was created. */
  @Prop({ type: Number, default: 0 })
  totalRecipients: number;

  @Prop({ type: Number, default: 0 })
  sentCount: number;

  @Prop({ type: Number, default: 0 })
  failedCount: number;

  /** The last user handled. Delivery resumes after this id. */
  @Prop({ type: Types.ObjectId, ref: 'User' })
  lastUserId?: Types.ObjectId;

  @Prop()
  startedAt?: Date;

  @Prop()
  finishedAt?: Date;

  @Prop()
  failureReason?: string;

  createdAt: Date;
  updatedAt: Date;
}

export const AdminBroadcastSchema =
  SchemaFactory.createForClass(AdminBroadcast);

// Built in production too (autoIndex is off there by default).
AdminBroadcastSchema.set('autoIndex', true);

// The history list, newest first.
AdminBroadcastSchema.index({ createdAt: -1 });
// "Is one already running?"
AdminBroadcastSchema.index({ status: 1 });
