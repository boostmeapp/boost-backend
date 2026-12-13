/** Bull queue that delivers admin broadcasts. */
export const ADMIN_BROADCAST_QUEUE = 'admin-broadcast';

export enum AdminBroadcastJobs {
  Deliver = 'deliver',
}

export interface DeliverBroadcastJob {
  broadcastId: string;
}

/** Users handled between two progress saves (and two cancel checks). */
export const BROADCAST_PAGE_SIZE = 200;

/**
 * Pause between pages. Each recipient costs a few Mongo writes and a queued
 * push, so this keeps a large broadcast from crowding out ordinary traffic.
 */
export const BROADCAST_PAGE_PAUSE_MS = 500;
