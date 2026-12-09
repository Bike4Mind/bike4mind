export type AdminAiSkipReason =
  'disabled' | 'no_model' | 'budget' | 'call_cap' | 'provider_down' | 'invalid_output' | 'in_flight' | 'error';

/** Which budget window refused a 'budget' or 'call_cap' skip (packages/server-utils/src/admin/ai/budget.ts). */
export type AdminAiBudgetLimit = 'monthly' | 'feature_daily' | 'feature_calls' | 'actor_daily';

/** An expected reason not to produce a suggestion; the runner reports it instead of throwing. */
export class AdminAiSkip extends Error {
  constructor(
    readonly reason: AdminAiSkipReason,
    /** Set on budget refusals. `resetsAt` is absent when the limit is configured to 0, which never resets. */
    readonly budget?: { limit: AdminAiBudgetLimit; resetsAt?: Date }
  ) {
    super(reason);
    this.name = 'AdminAiSkip';
  }
}
