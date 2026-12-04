import { useEffect, useRef } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useNavigate, useRouter } from '@tanstack/react-router';
import { toast } from 'sonner';
import { walkIsCurrent, type TutorialRunModule } from '@bike4mind/common';
import { useSessions } from '@client/app/contexts/SessionsContext';
import { fabFileKeys } from '@client/app/hooks/data/fabFileKeys';
import { useChatInput } from '@client/app/hooks/useChatInput';
import { useTutorialHost } from '../hostBase';
import { notify } from '../notify';
import { LANDED_EARLIER_NOTICE } from '../TutorialRunner';
import { tutorialProgressKey } from '../tutorialKeys';
import { useTutorialStoreApi } from '../useTutorialStore';
import { pickUpStep } from './pickUp';
import { isUnderPage, stepDestinationOf } from './stepPage';
import { useTutorialPicker } from './tutorialPickerStore';

export const START_FAILED_NOTICE = "Couldn't start that tutorial - please try again.";
export const RESUME_FAILED_NOTICE = "Couldn't pick that tutorial up - please try again.";
export const RESUME_FELL_BACK_NOTICE =
  "That tutorial can't be picked up where it stopped, so it starts from the beginning.";

/** The server refused the resume (the notebook was written in, or is gone): starting over is the way on. */
const resumeRefused = (error: unknown): boolean => {
  const status = (error as { response?: { status?: number } } | null)?.response?.status;
  return status === 404 || status === 409;
};

/**
 * The message the tutorial opens with, which the user sends from the composer to begin. Only a walk whose first
 * step sends it gets one: pre-filling a prompt behind an earlier step (an attach) would invite Send too soon.
 */
export const openingPromptOf = (tutorial: Pick<TutorialRunModule, 'steps'>): string | undefined => {
  const [first] = tutorial.steps;
  return first?.type === 'prompt' && first.turn === 0 ? first.prompt : undefined;
};

/**
 * Starts and resumes core tutorials. Starting opens a fresh tutorial notebook, puts the opening message in its
 * composer and lands the user there, with the coach card pointing at Send: nothing is sent for them.
 */
export function useCoreTutorialLauncher(modules: readonly TutorialRunModule[]) {
  const { apiBase, transport } = useTutorialHost();
  const store = useTutorialStoreApi();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const router = useRouter();
  const { changeSession } = useSessions();
  const closePicker = useTutorialPicker(s => s.setOpen);
  const setLaunching = useTutorialPicker(s => s.setLaunching);
  const pickerOpen = useTutorialPicker(s => s.open);

  const pickerOpenedAt = useRef<number | null>(null);
  useEffect(() => {
    if (!pickerOpen) {
      pickerOpenedAt.current = null;
      return;
    }
    pickerOpenedAt.current = Date.now();
    void queryClient.prefetchQuery({
      queryKey: tutorialProgressKey(apiBase),
      queryFn: transport.progress,
      staleTime: 0,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pickerOpen]);

  const goToSession = (sessionId: string) => navigate({ to: '/notebooks/$id', params: { id: sessionId } });

  /** Opens the walk where its step shows: its notebook, or the page an off-notebook step points into. */
  const goToStep = async (tutorial: TutorialRunModule, sessionId: string, stepId: string) => {
    const destination = stepDestinationOf(tutorial.steps, stepId);
    if (!destination) return goToSession(sessionId);
    // Off a notebook the host shows the walk only while its notebook is the current one (CoreTutorialHost), as it
    // is when the user walked from it to this page.
    await changeSession(sessionId);
    const { pathname, search: current } = router.state.location;
    // A page that needs a tab to render the step's anchor is not the step's page while another tab is open.
    const onTab = !destination.search || (current as { tab?: string } | undefined)?.tab === destination.search.tab;
    if (!isUnderPage(pathname, destination.to) || !onTab) await navigate(destination);
  };

  // One launch at a time: a double click must not open two tutorial notebooks. The picker stays open while the launch
  // is pending, closes just before navigating, and stays open on failure so the user can retry from it.
  const launching = useRef(false);
  const once =
    (launch: (moduleId: string) => Promise<void>) =>
    async (moduleId: string): Promise<void> => {
      if (launching.current) return;
      launching.current = true;
      setLaunching(true);
      try {
        await launch(moduleId);
      } finally {
        launching.current = false;
        setLaunching(false);
      }
    };

  const startNow = async (moduleId: string) => {
    const tutorial = modules.find(m => m.id === moduleId);
    if (!tutorial || tutorial.steps.length === 0) return;
    let started: Awaited<ReturnType<typeof transport.start>>;
    try {
      started = await transport.start({ moduleId });
    } catch (error) {
      console.warn('Tutorial start failed', error);
      notify(START_FAILED_NOTICE);
      return;
    }
    void queryClient.invalidateQueries({ queryKey: tutorialProgressKey(apiBase) });
    void queryClient.invalidateQueries({ queryKey: ['sessions'] });
    // The start issues the module's sample file, or lifts the user's copy to the top of Recent, server-side.
    void queryClient.invalidateQueries({ queryKey: fabFileKeys.all });
    const { sessionId, version, revision } = started;
    store.getState().begin({ moduleId, sessionId, stepId: tutorial.steps[0].id, version, revision });
    const opening = openingPromptOf(tutorial);
    const input = useChatInput.getState();
    if (opening) input.setDraft(sessionId, opening);
    closePicker(false);
    await goToSession(sessionId);
    if (opening) {
      input.setChatInputValue(opening);
      input.requestFocus();
    }
  };

  const resumeNow = async (moduleId: string) => {
    const tutorial = modules.find(m => m.id === moduleId);
    if (!tutorial) return;
    const live = store.getState().active;
    if (live?.moduleId === moduleId) {
      closePicker(false);
      await goToStep(tutorial, live.sessionId, live.stepId);
      return;
    }
    let progress: Awaited<ReturnType<typeof transport.progress>>;
    try {
      progress = await queryClient.fetchQuery({
        queryKey: tutorialProgressKey(apiBase),
        queryFn: transport.progress,
        // Progress fetched since the picker opened is fresh, so Resume does not wait on a second fetch. Compared by
        // timestamp rather than as an age, so a clock tick between here and the cache's own check cannot expire it.
        staleTime: query => {
          const openedAt = pickerOpenedAt.current;
          return openedAt !== null && query.state.dataUpdatedAt >= openedAt ? Infinity : 0;
        },
      });
    } catch (error) {
      console.warn('Tutorial progress failed', error);
      notify(RESUME_FAILED_NOTICE);
      return;
    }
    const entry = progress[moduleId];
    if (!entry || entry.status === 'finished' || !walkIsCurrent(entry, tutorial)) {
      await startNow(moduleId);
      return;
    }
    let resumed: Awaited<ReturnType<typeof transport.resume>>;
    try {
      resumed = await transport.resume({ moduleId });
    } catch (error) {
      // A transient failure must not throw the saved walk away for a fresh one.
      if (!resumeRefused(error)) {
        console.warn('Tutorial resume failed', error);
        notify(RESUME_FAILED_NOTICE);
        return;
      }
      notify(RESUME_FELL_BACK_NOTICE);
      await startNow(moduleId);
      return;
    } finally {
      void queryClient.invalidateQueries({ queryKey: tutorialProgressKey(apiBase) });
    }
    // A dialog step the reload closed goes back to the step that opens it, as a pick-up does.
    const picked = pickUpStep(tutorial.steps, entry.stepId);
    const stepId = picked?.step.id ?? tutorial.steps[0].id;
    store.getState().begin({
      moduleId,
      sessionId: resumed.sessionId,
      stepId,
      version: resumed.version,
      revision: resumed.revision,
      settledQuestIds: resumed.settledQuestIds,
    });
    if (picked?.earlier) toast(LANDED_EARLIER_NOTICE);
    closePicker(false);
    await goToStep(tutorial, resumed.sessionId, stepId);
  };

  return { start: once(startNow), resume: once(resumeNow) };
}
