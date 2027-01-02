import { useEffect, useLayoutEffect, useRef } from 'react';
import { useNavigate, useSearch } from '@tanstack/react-router';
import { useSessions, useWorkBenchActions } from '@client/app/contexts/SessionsContext';
import { clearSessionScopedViewerState, setSessionLayout } from '@client/app/hooks/useSessionLayout';
import { useDocumentTitle } from '@client/app/hooks/useDocumentTitle';
import { useQuestPreparation } from '@client/app/hooks/useQuestPreparation';
import { setQuestLaunchIntent, consumeTrustedQuestLaunch } from '@client/app/utils/questLaunchIntent';

const NewNotebookPage = () => {
  const { currentSessionId, setCurrentSession, setCurrentSessionId, setWorkBenchAgents } = useSessions();
  const { clearAllSessions } = useWorkBenchActions();
  const search = useSearch({ strict: false }) as { goal?: string; article?: string };
  const navigate = useNavigate();
  const hasProcessedQuestParams = useRef(false);
  // Snapshotted at mount, deliberately NOT a dependency below: this reset is a one-time "blank
  // notebook" action, and re-running it because a search param later changed would clear a live
  // session out from under the user.
  const arrivedWithDeepLink = useRef(!!search.article);
  // With no chat open, adds (Files Manager on Gears or Projects) stage into the '' bucket, which is
  // the one /new shows. Those files are for this notebook; only a chat being left gets cleared.
  const arrivedWithoutChat = useRef(!currentSessionId);
  const { setPreparingQuest, isPreparingQuest } = useQuestPreparation();

  useDocumentTitle(search.goal || isPreparingQuest ? 'Preparing Quest...' : 'New Notebook');

  // CRITICAL: Record the launch intent before useSendMessage's effect reads it. A commit runs
  // all its layout effects before any passive effect, and the shell mounts this component in
  // the same commit as the chat (shell.tsx), so the consuming effect finds the intent set.
  useLayoutEffect(() => {
    if (!hasProcessedQuestParams.current && search.goal) {
      hasProcessedQuestParams.current = true;
      // Only an in-app, same-tab launch (the /quests modal) may auto-submit. A
      // goal that arrives via an external /new?goal=... link or a post-login
      // redirectTo replay carries no trust flag, so it only pre-fills the composer
      // and never issues a request without a click.
      const trusted = consumeTrustedQuestLaunch();
      setQuestLaunchIntent({
        goal: search.goal,
        autoSubmit: trusted,
      });
      if (trusted) {
        setPreparingQuest(search.goal);
      }
      // Strip the params so a refresh or back-navigation cannot replay the
      // auto-submit (the intent itself is in-memory and consume-once).
      void navigate({ to: '/new', search: {}, replace: true });
    }
  }, [search.goal, setPreparingQuest, navigate]);

  // Runs on entering /new, from anywhere: the shell keeps the chat mounted, but mounts this
  // component only while /new is the matched child.
  useEffect(() => {
    // Clear workbench state for new notebook
    console.log('🧹 Clearing all workbench files for new notebook');
    clearAllSessions(arrivedWithoutChat.current ? '' : undefined);
    setWorkBenchAgents([]);

    setCurrentSession(null);
    setCurrentSessionId(null);
    // Skipped when an `?article=` deep link arrived (forwarded here by the retired /data-lakes
    // route): DataLakeExplorer opens that file by writing layout 'vertical' from a CHILD effect,
    // and child effects commit before this one. On a cold load its query is still in flight so
    // the ordering is harmless, but react-query serves a warm cache synchronously - re-opening a
    // shared link for a file already viewed this session - and then this 'hide' would land last
    // and swallow the viewer the link exists to open.
    if (!arrivedWithDeepLink.current) {
      setSessionLayout({ layout: 'hide' });
      // Hiding unmounts the file viewer before it can drop its own preview.
      clearSessionScopedViewerState();
    }
  }, [setCurrentSession, setCurrentSessionId, clearAllSessions, setWorkBenchAgents]);

  // Overlay is now rendered at app level (QuestPreparationOverlay in root layout)
  // so it persists across page navigation. The chat itself is the notebook shell's (shell.tsx).
  return null;
};

export default NewNotebookPage;
