import { FC, ReactNode } from 'react';
import { useGetSessionQuests } from '@client/app/hooks/data/sessions';

interface QuestWithReply {
  reply?: string | null;
  replies?: string[] | null;
}

export function hasAnyReply(quests: QuestWithReply[]): boolean {
  return quests.some(q => Boolean(q.reply) || Boolean(q.replies?.length));
}

interface AboveComposerSlotProps {
  sessionId: string | null;
  children?: ReactNode;
}

/** Host content shown directly above the composer once the session has at least one reply. */
const AboveComposerSlot: FC<AboveComposerSlotProps> = ({ sessionId, children }) => {
  const { data } = useGetSessionQuests(sessionId);
  if (!children) return null;
  const quests = (data?.pages ?? []).flatMap(page => page.data);
  if (!hasAnyReply(quests)) return null;
  return <div data-testid="session-above-composer">{children}</div>;
};

export default AboveComposerSlot;
