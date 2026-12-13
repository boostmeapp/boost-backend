import { BadRequestException } from '@nestjs/common';

/** The longest voice note a user may send. */
export const VOICE_NOTE_MAX_DURATION_MS = 120_000;

/**
 * Slack on top of the maximum: the app stops recording at the limit, but the
 * encoder flushes a little after that, so the file can run slightly long.
 */
export const VOICE_NOTE_DURATION_GRACE_MS = 2_000;

/** Bars in the waveform preview the client may attach. */
export const VOICE_NOTE_MAX_WAVEFORM_POINTS = 64;

/**
 * What a voice note carries as `text`.
 *
 * App versions that predate voice notes hide any message with neither text
 * nor an image, and would show nothing at all. With this they show a readable
 * bubble instead. Versions that know about voice notes render by `type` and
 * never display it.
 */
export const VOICE_NOTE_FALLBACK_TEXT =
  '🎤 Voice message. Update Boostra to listen.';

/** The chat-list preview and the push body for a voice note. */
export const VOICE_NOTE_PREVIEW_TEXT = '🎤 Voice message';

export enum VoiceNoteErrorCode {
  /** The audio reference is malformed, too long, or not the sender's. */
  Invalid = 'VOICE_INVALID',
}

/**
 * A rejected voice note. Carries a machine-readable `code` so the app can
 * tell it apart from a block, which is the only other reason a send fails.
 */
export class VoiceNoteException extends BadRequestException {
  constructor(
    readonly code: VoiceNoteErrorCode,
    message: string,
  ) {
    super({ message, code });
  }
}

/** What a client sends to attach a voice note to a message. */
export interface VoiceNoteInput {
  /** S3 key returned by POST /upload/voice-note. */
  key: string;
  durationMs: number;
  /** Optional loudness preview, values 0–1. */
  waveform?: number[];
}
