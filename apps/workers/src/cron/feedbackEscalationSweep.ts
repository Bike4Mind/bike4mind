import { connectDB } from '@bike4mind/database';
import { Logger } from '@bike4mind/observability';
import { Config } from '@bike4mind/server-utils/utils/config';
import { runFeedbackEscalationSweep } from '@bike4mind/server-utils/utils/feedbackOwnerRouting';
import { Resource } from 'sst';

/**
 * Hourly (infra/feedbackEscalationSweep.ts): assigns recent unowned New feedback and walks the
 * escalation ladder. A throw fails the run into the dead-letter queue, which infra/dlqAlarms.ts
 * alarms on; the next run is the retry.
 */
export async function handler() {
  const stage = Resource.App.stage;
  await connectDB(Config.MONGODB_URI.replace('%STAGE%', stage), undefined, { autoIndex: false, autoCreate: false });
  const result = await runFeedbackEscalationSweep();
  Logger.info('[feedback-escalation-sweep] done', result);
  return result;
}
