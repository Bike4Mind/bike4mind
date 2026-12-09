import { useEffect, useRef } from 'react';
import Button from '@mui/joy/Button';
import Stack from '@mui/joy/Stack';
import { B4MLLMToolsList, type B4MLLMTools } from '@bike4mind/common';
import { useLLM } from '@client/app/contexts/LLMContext';
import { useConfig } from '@client/app/hooks/data/settings';
import { useModelInfo } from '@client/app/hooks/data/useModelInfo';
import { isToolKeyMissing } from '@client/app/utils/toolMapping';
import type { TutorialStepProps } from '../types';

/**
 * Waits for the user to turn on the tool named by `params.tool`, then waits for Next so the card can say what
 * they just switched on. Nothing is sent: this is the toggle, not a run. An id that is not a core tool renders
 * nothing, as a missing one does.
 *
 * A tool left on would spend credits on the user's real chats after the walk, so one this step found off is
 * put back when the step ends, and on a reload or tab close, which run no effect cleanup while `tools` stays
 * persisted. Steps after this one cannot assume the tool is still on.
 *
 * Next is not held back when the tools panel would refuse the toggle: the tool's provider key is missing,
 * Fast mode (the panel disables every tool), a model without tool support (the panel has no toggle), or a model
 * list that failed to load (the panel has no toggle either). A list still loading keeps Next held back.
 *
 * Must stay in sync with the tools panel's own unsupported-model early return in ToolsSection.tsx, which is what
 * decides whether there is a switch to press at all. One deliberate difference: the panel treats a loading list
 * and a failed one alike, while this step holds Next back until the load has actually failed.
 *
 * `pagehide` also fires when the page enters the back-forward cache, so after Back the tool is off again and Next
 * is held back until it is re-enabled; accepted, since the step stays completable.
 */
export function ToolToggleStep({ step, complete, markDone }: TutorialStepProps) {
  const raw = step.params?.tool;
  const tool =
    typeof raw === 'string' && (B4MLLMToolsList as readonly string[]).includes(raw) ? (raw as B4MLLMTools) : undefined;
  const on = useLLM(state => (tool ? state.tools.includes(tool) : false));
  const toolMode = useLLM(state => state.toolMode);
  const model = useLLM(state => state.model);
  const { data: serverConfig } = useConfig();
  const { data: modelInfo, isError: modelInfoFailed } = useModelInfo();
  // Unsupported only once model info has loaded, so a slow load does not open the gate.
  const modelHasNoTools = modelInfo !== undefined && !modelInfo.find(m => m.id === model)?.supportsTools;
  // A failed list (after the query's retries) leaves the panel with no switch, the same as a model without tools.
  const modelInfoUnavailable = modelInfo === undefined && modelInfoFailed;
  const cannotToggle = tool
    ? isToolKeyMissing(tool, serverConfig?.toolAvailability) ||
      toolMode === 'fast' ||
      modelHasNoTools ||
      modelInfoUnavailable
    : false;

  const wasOff = useRef<boolean | undefined>(undefined);
  if (wasOff.current === undefined) wasOff.current = !on;

  useEffect(() => {
    markDone?.(on);
  }, [on, markDone]);

  useEffect(() => {
    if (!tool) return;
    const restore = () => {
      if (!wasOff.current) return;
      const { tools } = useLLM.getState();
      if (tools.includes(tool)) useLLM.setState({ tools: tools.filter(t => t !== tool) });
    };
    window.addEventListener('pagehide', restore);
    return () => {
      window.removeEventListener('pagehide', restore);
      restore();
    };
  }, [tool]);

  if (!tool) return null;
  return (
    <Stack direction="row" justifyContent="flex-end">
      <Button
        size="sm"
        variant="solid"
        disabled={!on && !cannotToggle}
        onClick={complete}
        data-testid="tutorial-step-next"
        data-tutorial-primary
      >
        {step.action ?? 'Next'}
      </Button>
    </Stack>
  );
}
