import { useMemo } from 'react';
import Box from '@mui/joy/Box';
import Stack from '@mui/joy/Stack';
import Typography from '@mui/joy/Typography';
import type { AgentPersona } from '@shared/agentPersona';
import { spawnPathOf } from '@shared/pendingDecisions';
import { DecisionCard, type DecisionAsker } from './DecisionCard';
import { byUrgency, rosterRankOf } from './decisionTree';
import type { AgentView } from './roster';
import { decisionKey } from './scene/dialogue';
import { useAnsweredElsewhere, type ShownDecision } from './useAnsweredElsewhere';
import { useTreeDecisions } from './useTreeDecisions';

/** The orchestrating conversation's name at the head of each path, when it has none of its own. */
const ROOT_FALLBACK = 'Orchestrator';

/** The name the stage gives an agent and its chain from the root, as a DecisionCard shows who asked. */
export function askerOf(
  agents: readonly AgentView[],
  personas: ReadonlyMap<string, AgentPersona>,
  sessionId: string,
  rootTitle: string
): DecisionAsker {
  const nameOf = (agent: AgentView) => personas.get(agent.id)?.label ?? agent.title;
  const chain = spawnPathOf(agents, sessionId);
  const self = chain.at(-1);
  return { name: self ? nameOf(self) : sessionId, path: [rootTitle, ...chain.map(nameOf)] };
}

/**
 * The tree's open decisions most urgent first (decisionTree.byUrgency), each one answered elsewhere kept up
 * a moment and flagged (useAnsweredElsewhere).
 */
function useShownTreeDecisions(agents: readonly AgentView[]) {
  const { byId, loadError, unsettled, refresh } = useTreeDecisions(agents);
  const decisions = useMemo(() => [...byId.values()].flat(), [byId]);
  const present = useMemo(() => new Set(agents.map(agent => agent.id)), [agents]);
  const { shown, markActed, markStale } = useAnsweredElsewhere(decisions, unsettled, present);
  const rankOf = rosterRankOf(agents);
  const ordered = byUrgency(shown, (item: ShownDecision) => rankOf(item.decision.sessionId));
  return { shown: ordered, loadError, refresh, markActed, markStale };
}

/**
 * Everything the agents under an Orchestrate parent are waiting on, flat, so a run can be minded
 * from the parent without opening any agent. Hidden when nothing is open.
 */
export function NeedsYouStrip({
  agents,
  personas,
  rootTitle,
  onOpenDetails,
}: {
  agents: readonly AgentView[];
  personas: ReadonlyMap<string, AgentPersona>;
  rootTitle?: string;
  onOpenDetails(sessionId: string): void;
}) {
  const { shown, loadError, refresh, markActed, markStale } = useShownTreeDecisions(agents);
  if (shown.length === 0 && !loadError) return null;
  const openCount = shown.filter(item => !item.answeredElsewhere).length;
  const root = rootTitle?.trim() || ROOT_FALLBACK;

  return (
    <Box
      role="region"
      aria-label="Needs you"
      // Focusable so the list can be scrolled from the keyboard once it overflows.
      tabIndex={0}
      data-testid="orchestrator-needs-you-strip"
      sx={{
        flexShrink: 0,
        maxHeight: '40%',
        overflowY: 'auto',
        overscrollBehavior: 'contain',
        px: 1.5,
        pb: 1,
        borderBottom: '1px solid',
        borderColor: 'divider',
      }}
    >
      <Typography level="title-sm" color="warning" sx={{ py: 0.75 }} data-testid="orchestrator-needs-you-strip-title">
        {openCount > 0 ? `Needs you (${openCount})` : 'Needs you'}
      </Typography>
      {loadError && (
        <Typography level="body-xs" color="danger" data-testid="orchestrator-needs-you-strip-error">
          {loadError}
        </Typography>
      )}
      <Stack spacing={1.5}>
        {shown.map(({ decision, answeredElsewhere }) => (
          <DecisionCard
            key={decisionKey(decision)}
            decision={decision}
            asker={askerOf(agents, personas, decision.sessionId, root)}
            answeredElsewhere={answeredElsewhere}
            onOpenDetails={onOpenDetails}
            onSettled={refresh}
            onActed={() => markActed(decision)}
            onStale={() => markStale(decision)}
          />
        ))}
      </Stack>
    </Box>
  );
}
