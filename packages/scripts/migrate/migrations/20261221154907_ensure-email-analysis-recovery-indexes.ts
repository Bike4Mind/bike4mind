import {
  EmailAnalysisAttempt,
  EmailAnalysisResult,
  EmailAnalysisSubjectFence,
} from '@bike4mind/database/models/infra/email/EmailAnalysisAttemptModel';
import { type MigrationFile } from './index';

const migration: MigrationFile = {
  id: 20261221154907,
  name: 'ensure email analysis recovery indexes',
  rerunSafe: 'Existing collections and matching indexes are reused when the migration runs again.',

  up: async () => {
    await EmailAnalysisAttempt.createIndexes();
    await EmailAnalysisResult.createIndexes();
    await EmailAnalysisSubjectFence.createCollection();
  },

  down: async () => {
    // Keep erasure fences and result expiry in place for attempts that were already written.
  },
};

export default migration;
