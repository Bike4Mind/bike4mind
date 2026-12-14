/**
 * How long a `running` quest can go without an update before it is treated as dead rather than live.
 *
 * A quest is considered stuck as a pure function of LIVENESS, not content: it is still 'running'
 * yet its `updatedAt` has gone stale past this threshold. The server-side streaming heartbeat bumps
 * `updatedAt` every ~10s for as long as the Lambda is alive, so any actively-streaming quest looks
 * fresh well before this; only a genuinely dead run (Lambda hard-killed/OOM, execution-timeout, or a
 * lost terminal WebSocket frame) ages past it.
 *
 * 120s = 12x the 10s streaming heartbeat, so a live run survives many missed beats before it can
 * ever look stuck; only a genuinely dead run (no heartbeat at all) crosses it.
 *
 * One value for both readers, which must agree on when a run is dead: the timeout recovery
 * (packages/server-utils/src/chatCompletion/questTimeoutRecovery.ts) settles the quest, and history
 * (isTurnInFlight in b4m-core/utils/src/llm/utils.ts) starts replaying it.
 */
export const QUEST_TIMEOUT_THRESHOLD_MS = 120_000;
