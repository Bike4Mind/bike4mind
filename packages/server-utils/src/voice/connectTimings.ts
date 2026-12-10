// The steps of connecting a realtime voice call, in the order they are normally reached. The
// browser reports when each was reached, in ms since the call button was pressed
// (apps/client/app/components/Session/RealtimeVoice/connectProbe.ts), and
// POST /api/voice/v2/sessions/{id}/activity logs what it reports.
export const CONNECT_STEPS = [
  // The previous call on this tab finished settling.
  'settled',
  // The start request left the browser and its response arrived, by the network's clock. A late
  // 'session' after an early 'sessionReceived' means the page was too busy to read the response.
  'sessionSent',
  'sessionReceived',
  // Our server answered with the call's token.
  'session',
  // Microphone requests in the order they were made: the warm-up opened with the click, then the
  // SDK's own two.
  'mic1Start',
  'mic1Done',
  'mic2Start',
  'mic2Done',
  'mic3Start',
  'mic3Done',
  // The browser began building the media connection.
  'offer',
  // The provider answered over its signaling channel.
  'signal',
  'ice',
  'media',
  // The call went live.
  'connected',
] as const;

// A frame that comes at least this late counts as a stall: the page was frozen for that long.
export const CONNECT_STALL_MS = 100;

// How much the page froze while the call was connecting: the number of stalls, their total and
// longest length in ms, and when the longest began, in ms since the call button was pressed.
export const CONNECT_STALL_STATS = ['stalls', 'stallMs', 'worstStallMs', 'worstStallAt'] as const;

export type ConnectStep = (typeof CONNECT_STEPS)[number];
export type ConnectStallStat = (typeof CONNECT_STALL_STATS)[number];
export type ConnectTimings = Partial<Record<ConnectStep | ConnectStallStat, number>>;
