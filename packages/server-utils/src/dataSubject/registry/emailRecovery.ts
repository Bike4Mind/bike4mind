import type { DataHolderRegistry } from '../types';

export const emailRecoveryHolders = {
  EmailAnalysisAttempt: {
    kind: 'holder',
    beforeErasure: ['purgeEmailAnalysisAttempts'],
    references: [
      {
        path: 'userId',
        matchBy: 'userId',
        action: 'anonymize',
        alsoRedact: ['emailId', 'organizationId', 'requestId', 'usageEventId', 'usage', 'dispatchToken'],
      },
    ],
    secretPaths: ['usage', 'dispatchToken'],
    unrelatedPaths: ['emailId'],
  },
  EmailAnalysisResult: {
    kind: 'viaParent',
    parent: 'EmailAnalysisAttempt',
    foreignKey: '_id',
    deleteWhenParentAnonymized: true,
    secretPaths: ['result'],
  },
  EmailAnalysisSubjectFence: {
    kind: 'pseudonymous',
    note: 'Irreversible subject fence prevents email recovery from restoring erased identifiers.',
  },
} satisfies DataHolderRegistry;
