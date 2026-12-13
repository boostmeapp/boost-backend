import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document, Types } from 'mongoose';
import mongoosePaginate from 'mongoose-paginate-v2';

/**
 * Someone asked to follow a private account and has not been answered yet.
 *
 * Kept apart from `follows` on purpose: a row there always means an approved
 * follower, so everything that reads it (counts, the following feed, the
 * mutual-follow check for calls) needs no knowledge of requests. Accepting a
 * request deletes it and creates the follow; declining or cancelling just
 * deletes it.
 */
@Schema({ timestamps: true, collection: 'follow_requests' })
export class FollowRequest extends Document {
  @Prop({ type: Types.ObjectId, ref: 'User', required: true })
  requester: Types.ObjectId;

  @Prop({ type: Types.ObjectId, ref: 'User', required: true })
  target: Types.ObjectId;

  createdAt: Date;
  updatedAt: Date;
}

export const FollowRequestSchema = SchemaFactory.createForClass(FollowRequest);
// The connection turns autoIndex off in production; this collection is new,
// so its indexes have to be built there too.
FollowRequestSchema.set('autoIndex', true);

FollowRequestSchema.plugin(mongoosePaginate as any);

// One open request per pair.
FollowRequestSchema.index({ requester: 1, target: 1 }, { unique: true });
// "Requests waiting for me", newest first.
FollowRequestSchema.index({ target: 1, createdAt: -1 });
