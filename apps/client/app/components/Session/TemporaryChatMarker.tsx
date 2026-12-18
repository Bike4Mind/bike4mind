import React from 'react';
import { useSessions } from '@client/app/contexts/SessionsContext';
import TemporaryChatPill, { isUserTemporaryChat } from './TemporaryChatPill';

type TemporaryChatMarkerProps = React.ComponentProps<typeof TemporaryChatPill>;

/**
 * The Temporary chat pill for the open session, or nothing when it is not a user's temporary chat. Sits at
 * the top of whichever surface shows the chat: the centre of SessionTop on desktop (reportAnchor), hanging
 * under the phone top bar (Notebook Header), and the floating and docked chat headers. On /new the splash explains the choice
 * instead (TemporaryChatIntro).
 */
const TemporaryChatMarker: React.FC<TemporaryChatMarkerProps> = props => {
  const { currentSession } = useSessions();
  if (!isUserTemporaryChat(currentSession)) return null;
  return <TemporaryChatPill {...props} />;
};

export default TemporaryChatMarker;
