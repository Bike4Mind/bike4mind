import { useEffect, useMemo, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useLocation, useNavigate } from '@tanstack/react-router';
import { walkIsCurrent, type TutorialRunModule } from '@bike4mind/common';
import { useSessions } from '@client/app/contexts/SessionsContext';
import { useGetSessionQuests } from '@client/app/hooks/data/sessions';
import { useCoreTutorialsOff, useTutorialsEnabled } from '@client/app/hooks/data/tutorials';
import { useTutorialProgress, useTutorialRunModules } from '@client/app/hooks/tutorials/useTutorialRun';
import { useTutorialAutoRouteOff } from '../agentMode';
import { notify } from '../notify';
import { CORE_TUTORIALS_API_BASE, TutorialHostProvider } from '../TutorialHostContext';
import { LANDED_EARLIER_NOTICE, LANDED_EARLIER_TOAST, OFF_NOTICE, TutorialRunner } from '../TutorialRunner';
import { tutorialModulesKey, tutorialProgressKey } from '../tutorialKeys';
import type { TutorialQuest } from '../types';
import { useTutorialStore, useTutorialStoreApi } from '../useTutorialStore';
import { CORE_TUTORIAL_STEPS } from './coreTutorialSteps';
import { nextInTrack } from './pickerModel';
import { isNotebookPath, pickUpStep, readTabWalk, writeTabWalk } from './pickUp';
import { TutorialPicker } from './TutorialPicker';
import { useTutorialPicker } from './tutorialPickerStore';
import { useCoreTutorialLauncher } from './useCoreTutorialLauncher';

const NO_MODULES: readonly TutorialRunModule[] = [];

/**
 * Core's tutorial host: the picker, and the runner for a walk on its own notebook or on a page outside any notebook.
 * Renders nothing, and asks the server nothing, until an admin switches core tutorials on.
 */
export function CoreTutorialHost() {
  const enabled = useTutorialsEnabled();
  const coreOff = useCoreTutorialsOff();
  const setHostState = useTutorialPicker(state => state.setHostState);
  // With tutorials off nothing picks a reloaded walk up.
  useEffect(() => {
    if (coreOff) setHostState({ walkResuming: false });
  }, [coreOff, setHostState]);
  if (!enabled) return null;
  return (
    <TutorialHostProvider apiBase={CORE_TUTORIALS_API_BASE} steps={CORE_TUTORIAL_STEPS}>
      <CoreTutorialHostInner />
    </TutorialHostProvider>
  );
}

function CoreTutorialHostInner() {
  const { currentSessionId } = useSessions();
  const offNotebook = !isNotebookPath(useLocation({ select: location => location.pathname }));
  // The walk this tab showed before a reload; done once a walk has shown since, or the pick-up below found none.
  const [tabWalk] = useState(readTabWalk);
  const tabWalkDone = useRef(tabWalk === null);
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const store = useTutorialStoreApi();
  const active = useTutorialStore(state => state.active);
  const modulesQuery = useTutorialRunModules();
  const progressQuery = useTutorialProgress();
  const modules = modulesQuery.data ?? NO_MODULES;
  const { start, resume } = useCoreTutorialLauncher(modules);
  const { open, setOpen, requestedTrack, clearTrackRequest, setHostState } = useTutorialPicker();
  useTutorialAutoRouteOff(currentSessionId);

  useEffect(() => {
    setHostState({ hostMounted: true });
    return () => setHostState({ hostMounted: false, walkOnScreen: false, walkResuming: false, walkPrompt: null });
  }, [setHostState]);

  // A track an entry point asked for continues where the user stands in it.
  useEffect(() => {
    if (!requestedTrack) return;
    // A request the lists cannot answer is dropped, so it never fires later on a background refetch.
    if (modulesQuery.isError || progressQuery.isError) {
      clearTrackRequest();
      setOpen(true);
      return;
    }
    if (!modulesQuery.isSuccess || progressQuery.isPending) return;
    clearTrackRequest();
    const next = nextInTrack(modules, progressQuery.data, requestedTrack);
    if (!next) setOpen(true);
    else if (next.status === 'in_progress') void resume(next.tutorial.id);
    else void start(next.tutorial.id);
  }, [
    requestedTrack,
    modulesQuery.isError,
    progressQuery.isError,
    modulesQuery.isSuccess,
    progressQuery.isPending,
    progressQuery.data,
    modules,
    clearTrackRequest,
    setOpen,
    resume,
    start,
  ]);

  const activeModuleId = active?.moduleId;
  const activeSessionId = active?.sessionId;
  // With no walk on screen the tab walk is kept until the pick-up has looked, so a second reload before the lists
  // load still finds it.
  useEffect(() => {
    if (activeModuleId && activeSessionId) {
      tabWalkDone.current = true;
      writeTabWalk({ moduleId: activeModuleId, sessionId: activeSessionId });
    } else if (tabWalkDone.current) writeTabWalk(null);
  }, [activeModuleId, activeSessionId]);

  // A reload, or coming back to the tutorial's notebook, picks the walk up where it was saved. A reload on a page
  // outside any notebook (a Projects step) picks up the walk this tab showed. A walk the user left stays left until
  // they resume it.
  const pickedUpFor = useRef<string | null>(null);
  useEffect(() => {
    const pickUpSessionId =
      currentSessionId ?? (offNotebook && !tabWalkDone.current ? (tabWalk?.sessionId ?? null) : null);
    if (!pickUpSessionId || pickedUpFor.current === pickUpSessionId) return;
    // A walk already running here counts as picked up, so leaving it does not restart it. One running on another
    // notebook is left alone, and this notebook is looked at again once it ends.
    if (active) {
      if (active.sessionId === pickUpSessionId) pickedUpFor.current = pickUpSessionId;
      return;
    }
    if (!modulesQuery.isSuccess || !progressQuery.data) return;
    pickedUpFor.current = pickUpSessionId;
    const fromTabWalk = !currentSessionId;
    for (const tutorial of modules) {
      if (fromTabWalk && tutorial.id !== tabWalk?.moduleId) continue;
      const entry = progressQuery.data[tutorial.id];
      if (entry?.sessionId !== pickUpSessionId || entry.status !== 'in_progress' || !walkIsCurrent(entry, tutorial)) {
        continue;
      }
      const picked = pickUpStep(tutorial.steps, entry.stepId);
      if (!picked) continue;
      store.getState().begin({
        moduleId: tutorial.id,
        sessionId: entry.sessionId,
        stepId: picked.step.id,
        version: tutorial.version,
        revision: tutorial.revision,
        settledQuestIds: entry.settledQuestIds,
      });
      if (picked.earlier) notify(LANDED_EARLIER_NOTICE, LANDED_EARLIER_TOAST);
      return;
    }
    if (fromTabWalk) writeTabWalk(null);
    setHostState({ walkResuming: false });
  }, [
    currentSessionId,
    offNotebook,
    tabWalk,
    active,
    modulesQuery.isSuccess,
    progressQuery.data,
    modules,
    store,
    setHostState,
  ]);

  // The lists failing leaves nothing to pick up, so the hold on first-run surfaces ends.
  useEffect(() => {
    if (modulesQuery.isError || progressQuery.isError) setHostState({ walkResuming: false });
  }, [modulesQuery.isError, progressQuery.isError, setHostState]);

  // A tutorial switched off while it ran leaves nothing to walk.
  useEffect(() => {
    if (!activeModuleId || !modulesQuery.isSuccess || modules.some(m => m.id === activeModuleId)) return;
    store.getState().end();
    void queryClient.invalidateQueries({ queryKey: tutorialProgressKey(CORE_TUTORIALS_API_BASE) });
    notify(OFF_NOTICE);
  }, [activeModuleId, modulesQuery.isSuccess, modules, store, queryClient]);

  // Off a notebook with none open, the walk shows wherever the user is; on a notebook, only on its own.
  const onTutorialSession = Boolean(
    active && (active.sessionId === currentSessionId || (offNotebook && currentSessionId === null))
  );
  const questsQuery = useGetSessionQuests(onTutorialSession ? (activeSessionId ?? null) : null);
  const quests = useMemo(
    () => (questsQuery.data?.pages ?? []).flatMap(page => page.data) as unknown as TutorialQuest[],
    [questsQuery.data]
  );
  const script = onTutorialSession ? modules.find(m => m.id === active?.moduleId) : undefined;
  const step = script?.steps.find(s => s.id === active?.stepId);
  const walkPrompt = step?.type === 'prompt' ? (step.prompt ?? null) : null;
  useEffect(
    () =>
      setHostState({ walkOnScreen: onTutorialSession, walkPrompt, ...(onTutorialSession && { walkResuming: false }) }),
    [onTutorialSession, walkPrompt, setHostState]
  );

  return (
    <>
      {script && (
        <TutorialRunner
          key={script.id}
          script={script}
          quests={quests}
          skippable
          onStartModule={moduleId => void start(moduleId)}
          onExit={() => void navigate({ to: '/new' })}
          onShowSteps={() => setOpen(true)}
          onChanged={() => {
            void queryClient.invalidateQueries({ queryKey: tutorialModulesKey(CORE_TUTORIALS_API_BASE) });
            void queryClient.invalidateQueries({ queryKey: tutorialProgressKey(CORE_TUTORIALS_API_BASE) });
          }}
        />
      )}
      <TutorialPicker
        open={open}
        onClose={() => setOpen(false)}
        modules={modules}
        progress={progressQuery.data}
        liveModuleId={activeModuleId}
        loading={modulesQuery.isPending}
        onStart={moduleId => void start(moduleId)}
        onResume={moduleId => void resume(moduleId)}
      />
    </>
  );
}
