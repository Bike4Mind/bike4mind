import { useEffect, useRef } from 'react';
import Button from '@mui/joy/Button';
import Stack from '@mui/joy/Stack';
import type { B4MLLMTools } from '@bike4mind/common';
import { useLLM } from '@client/app/contexts/LLMContext';
import { useConfig } from '@client/app/hooks/data/settings';
import { isToolKeyMissing } from '@client/app/utils/toolMapping';
import type { TutorialStepProps } from '../types';

/**
 * Waits for the user to turn on the tool named by `params.tool`, then waits for Next so the card can say what
 * they just switched on. Nothing is sent: this is the toggle, not a run.
 *
 * A tool left on would spend credits on the user's real chats after the walk, so one this step found off is
 * put back when the step ends. Steps after this one cannot assume the tool is still on.
 *
 * The tools panel refuses the toggle while the tool's provider key is missing, so Next is not held back then.
 */
export function ToolToggleStep({ step, complete, markDone }: TutorialStepProps) {
  const tool = typeof step.params?.tool === 'string' ? (step.params.tool as B4MLLMTools) : undefined;
  const on = useLLM(state => (tool ? state.tools.includes(tool) : false));
  const { data: serverConfig } = useConfig();
  const cannotToggle = tool ? isToolKeyMissing(tool, serverConfig?.toolAvailability) : false;

  const wasOff = useRef<boolean | undefined>(undefined);
  if (wasOff.current === undefined) wasOff.current = !on;

  useEffect(() => {
    markDone?.(on);
  }, [on, markDone]);

  useEffect(
    () => () => {
      if (!tool || !wasOff.current) return;
      const { tools } = useLLM.getState();
      if (tools.includes(tool)) useLLM.setState({ tools: tools.filter(t => t !== tool) });
    },
    [tool]
  );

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
