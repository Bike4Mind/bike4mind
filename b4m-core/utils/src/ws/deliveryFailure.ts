/** API Gateway rejects a larger WebSocket message outright, so the client never sees it. */
export const WS_MAX_FRAME_BYTES = 128 * 1024;

export type FrameFailureReason = 'gone' | 'too_large' | 'throttled' | 'forbidden' | 'other';

/** `gone` is a closed socket: routine, and cleaned up by the sender. */
export function classifyFrameFailure(error: unknown): FrameFailureReason {
  switch (error instanceof Error ? error.name : undefined) {
    case 'GoneException':
      return 'gone';
    case 'PayloadTooLargeException':
      return 'too_large';
    case 'LimitExceededException':
    case 'ThrottlingException':
      return 'throttled';
    case 'ForbiddenException':
      return 'forbidden';
    default:
      return 'other';
  }
}

export const frameBytes = (frame: unknown): number => Buffer.byteLength(JSON.stringify(frame) ?? '');

/** What happened to one frame across the user's open sockets. */
export type FrameDelivery = { connections: number; delivered: number; failures: FrameFailureReason[] };
