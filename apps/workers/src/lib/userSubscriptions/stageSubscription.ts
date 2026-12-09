/**
 * Whether a Stripe subscription belongs to this stage: stamped with it at checkout, or, for a
 * subscription that predates the stamp, production only. Same rule as the credit purchase cron.
 */
export function isStageSubscription(sub: { metadata?: Record<string, string> | null }, stage: string): boolean {
  const stamped = sub.metadata?.stage;
  return stamped ? stamped === stage : stage === 'production';
}
