import type { DataHolderRegistry } from '../types';

export const analyticsHolders = {
  // Platform-wide daily counts; only the internal accounts' ids are listed, so WAU/MAU can be re-derived.
  AnalyticsDaily: {
    kind: 'holder',
    references: [{ path: 'internal.userIds', matchBy: 'userId', action: 'pullFromArray' }],
  },
  AnalyticsHop: {
    kind: 'pseudonymous',
    note: "Cross-product click record keyed by a random hop id, visit ids and the source product's visitor hash; no user id. A signup bound to it records the hop on the User document.",
  },
  ExploreDailyTotal: {
    kind: 'noUserData',
    note: 'Daily counts of signed-out Explore visits, page opens and Sign up clicks; aggregate only.',
  },
  // One row per user-facing operation attempt and its outcome, for adoption measurement.
  FeatureOperation: {
    kind: 'holder',
    references: [{ path: 'userId', matchBy: 'userId', action: 'deleteDocument' }],
  },
  FeatureOperationCoverage: {
    kind: 'noUserData',
    note: 'When attempt recording started for each feature; no user reference.',
  },
  FeatureUsedClaim: {
    kind: 'pseudonymous',
    note: 'Send-once marker for a feature_used event, keyed by a hash built from a salted HMAC of the user id; expires after 3 days.',
  },
  // Admin-recorded launch and eligibility history; `note` is the admin's free text and is not scanned.
  FeatureRelease: {
    kind: 'holder',
    references: [{ path: 'createdBy', matchBy: 'userId', action: 'anonymize' }],
  },
  // Per-user daily activity counters; the charges themselves are on the credit ledger.
  AnalyticsUserDay: {
    kind: 'holder',
    references: [{ path: 'userId', matchBy: 'userId', action: 'deleteDocument' }],
  },
} satisfies DataHolderRegistry;
