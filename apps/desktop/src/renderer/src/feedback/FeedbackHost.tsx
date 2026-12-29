import { SendFeedbackDialog } from '../auth/SendFeedbackDialog';
import { useFeedbackStore } from './feedbackStore';

/** The window's one feedback dialog, mounted above every route so signed-out screens have it too. */
export function FeedbackHost() {
  const request = useFeedbackStore(state => state.request);
  const close = useFeedbackStore(state => state.closeFeedback);
  return request && <SendFeedbackDialog request={request} onClose={close} />;
}
