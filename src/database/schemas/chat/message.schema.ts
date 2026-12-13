import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document, Types } from 'mongoose';
import mongoosePaginate from 'mongoose-paginate-v2';

export enum MessageType {
  Text = 'text',
  /** A system message recording a call in this thread. */
  Call = 'call',
  /** A recorded voice note. The audio is in `audio`. */
  Voice = 'voice',
}

/** Snapshot of the call a `call` message records. */
@Schema({ _id: false })
export class MessageCallInfo {
  @Prop({ type: Types.ObjectId, ref: 'Call', required: true })
  callId: Types.ObjectId;

  @Prop({ type: String, required: true })
  callType: string;

  @Prop({ type: String, required: true })
  status: string;

  @Prop({ type: Number, default: 0 })
  durationSeconds: number;
}

const MessageCallInfoSchema = SchemaFactory.createForClass(MessageCallInfo);

/**
 * The story a message was sent from.
 *
 * A snapshot, not a live lookup: the media keys are copied in so the thread
 * can still show what was replied to once the story has expired. Stories are
 * never deleted, so `storyId` also stays resolvable.
 */
@Schema({ _id: false })
export class MessageStoryRef {
  @Prop({ type: Types.ObjectId, ref: 'Story', required: true })
  storyId: Types.ObjectId;

  @Prop({ type: Types.ObjectId, ref: 'User', required: true })
  owner: Types.ObjectId;

  @Prop({ type: String, required: true })
  mediaType: string;

  /** S3 key of the story's media, as it was at reply time. */
  @Prop({ type: String, required: true })
  mediaKey: string;

  @Prop({ type: String })
  thumbnailKey?: string;

  @Prop({ type: Date, required: true })
  postedAt: Date;
}

const MessageStoryRefSchema = SchemaFactory.createForClass(MessageStoryRef);

/** The recording a `voice` message carries. */
@Schema({ _id: false })
export class MessageAudio {
  /** S3 key of the recording. A URL is issued from it on every read. */
  @Prop({ type: String, required: true })
  key: string;

  @Prop({ type: Number, required: true })
  durationMs: number;

  @Prop({ type: String, default: 'audio/mp4' })
  mimeType: string;

  @Prop({ type: Number, default: 0 })
  sizeBytes: number;

  /** Loudness preview for drawing the bubble, values 0–1. May be empty. */
  @Prop({ type: [Number], default: undefined })
  waveform?: number[];
}

const MessageAudioSchema = SchemaFactory.createForClass(MessageAudio);

@Schema({ timestamps: true, collection: 'messages' })
export class Message extends Document {
  // Existing rows have no type and read as text.
  @Prop({ type: String, enum: Object.values(MessageType), default: MessageType.Text })
  type: MessageType;

  /** Set only when type is `call`. The sender is the call's initiator. */
  @Prop({ type: MessageCallInfoSchema })
  call?: MessageCallInfo;

  /**
   * Set when the message was sent as a reply to a story. The message stays an
   * ordinary text message, so a client that knows nothing about stories still
   * renders it correctly — it just misses the preview.
   */
  @Prop({ type: MessageStoryRefSchema })
  story?: MessageStoryRef;

  /**
   * Set only when type is `voice`. `text` then holds a fallback sentence, so
   * an app version that predates voice notes shows a readable bubble.
   */
  @Prop({ type: MessageAudioSchema })
  audio?: MessageAudio;

  @Prop({ type: Types.ObjectId, ref: 'Conversation', required: true })
  conversation: Types.ObjectId;

  @Prop({ type: Types.ObjectId, ref: 'User', required: true })
  sender: Types.ObjectId;

  @Prop({ type: Types.ObjectId, ref: 'User', required: true })
  recipient: Types.ObjectId;

  @Prop({ type: String, default: '' })
  text: string;

  @Prop({ type: String, default: '' })
  image: string;

  @Prop({ type: Boolean, default: false })
  isRead: boolean;

  @Prop({ type: Boolean, default: false })
  isEdited: boolean;

  /**
   * Set when the message is one recipient's copy of an admin broadcast.
   * Absent on every other message, including a single admin-to-user message.
   */
  @Prop({ type: Types.ObjectId, ref: 'AdminBroadcast' })
  adminBroadcastId?: Types.ObjectId;

  createdAt: Date;
  updatedAt: Date;
}

export const MessageSchema = SchemaFactory.createForClass(Message);

MessageSchema.plugin(mongoosePaginate as any);

MessageSchema.index({ conversation: 1, createdAt: -1 });
MessageSchema.index({ sender: 1, recipient: 1 });
// One copy of a broadcast per recipient, so a retried or resumed delivery can
// never message the same user twice. Partial rather than sparse: `recipient`
// is on every message, so a sparse index would cover them all and reject a
// user's second ordinary message.
//
// autoIndex is off in production and this collection does not opt in, so
// there the index is created by hand before deploying — see the plan.
MessageSchema.index(
  { adminBroadcastId: 1, recipient: 1 },
  {
    unique: true,
    partialFilterExpression: { adminBroadcastId: { $exists: true } },
    name: 'adminBroadcast_recipient_unique',
  },
);
// "Replies to this story", for a story's own activity.
MessageSchema.index({ 'story.storyId': 1, createdAt: -1 }, { sparse: true });
