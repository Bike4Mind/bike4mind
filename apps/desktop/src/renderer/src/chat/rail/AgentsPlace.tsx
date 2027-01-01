import type { ReactNode } from 'react';
import Box from '@mui/joy/Box';
import Button from '@mui/joy/Button';
import Chip from '@mui/joy/Chip';
import List from '@mui/joy/List';
import ListItem from '@mui/joy/ListItem';
import ListItemButton from '@mui/joy/ListItemButton';
import Stack from '@mui/joy/Stack';
import Typography from '@mui/joy/Typography';
import type { AgentState } from '@shared/agentState';
import type { ChatSessionMode } from '@shared/chat';
import { RailAgentsIcon, RailChatIcon, RailCodeIcon, RailStudioIcon } from '../icons';
import { columnStackSx, contentColumnSx, scrollingColumnHostSx } from '../layout';
import { DecisionCard } from '../orchestrator/DecisionCard';
import { decisionKey } from '../orchestrator/scene/dialogue';
import { stateJoyColor } from '../orchestrator/statePalette';
import { timeAgo } from '../prBarModel';
import { RequestFocusContext } from '../requestFocus';
import type { BoardEntry, BoardGroup, BoardGroupKey, BoardProject } from './agentsBoard';
import { useBoardDecisions, type BoardDecisions } from './useBoardDecisions';

const MODE_ICON: Record<ChatSessionMode, () => ReactNode> = {
  chat: RailChatIcon,
  code: RailCodeIcon,
  studio: RailStudioIcon,
};

const MODE_LABEL: Record<ChatSessionMode, string> = { chat: 'Chat', code: 'Code', studio: 'Studio' };

/** Each group in its agent-state colour, so the board reads like the stage and the dock. */
const GROUP_STATE: Record<BoardGroupKey, AgentState> = {
  waiting: 'needs-you',
  failed: 'failed',
  finished: 'done',
  running: 'working',
};

interface AgentsPlaceProps {
  groups: readonly BoardGroup[];
  /** Opens the session in its own place: Chat, Code or Studio. */
  onOpen(sessionId: string): void;
  onMarkRead(sessionId: string): void;
  /** Every orchestration at a glance, settled agents included. */
  onOpenMissionControl?: () => void;
}

/**
 * The Agents place: one board of every session waiting on the user or running, whatever place it lives
 * in, with what each one asks answerable on its row.
 */
export function AgentsPlace({ groups, onOpen, onMarkRead, onOpenMissionControl }: AgentsPlaceProps) {
  const now = Date.now();
  const decisions = useBoardDecisions(groups);
  return (
    <Stack sx={{ flex: 1, minWidth: 0, ...columnStackSx }} data-testid="agents-place">
      <Box sx={{ borderBottom: '1px solid', borderColor: 'divider' }}>
        <Stack direction="row" alignItems="center" spacing={1} sx={{ ...contentColumnSx, py: 1.25 }}>
          <Typography level="title-md" sx={{ flex: 1, minWidth: 0 }}>
            Agents
          </Typography>
          {onOpenMissionControl && (
            <Button
              size="sm"
              variant="plain"
              color="neutral"
              onClick={onOpenMissionControl}
              data-testid="agents-place-mission-control-btn"
            >
              Mission Control
            </Button>
          )}
        </Stack>
      </Box>
      <Box sx={{ flex: 1, minHeight: 0, ...scrollingColumnHostSx }}>
        <Box sx={{ ...contentColumnSx, py: 2 }}>
          {groups.length === 0 ? (
            <EmptyBoard />
          ) : (
            <RequestFocusContext.Provider value={false}>
              <Stack spacing={2.5}>
                {groups.map(group => (
                  <BoardSection
                    key={group.key}
                    group={group}
                    now={now}
                    decisions={decisions}
                    onOpen={onOpen}
                    onMarkRead={onMarkRead}
                  />
                ))}
              </Stack>
            </RequestFocusContext.Provider>
          )}
        </Box>
      </Box>
    </Stack>
  );
}

function EmptyBoard() {
  return (
    <Stack alignItems="center" spacing={1} sx={{ py: 8, textAlign: 'center' }} data-testid="agents-place-empty">
      <Box sx={{ color: 'text.tertiary', '& svg': { width: 28, height: 28 } }}>
        <RailAgentsIcon />
      </Box>
      <Typography level="title-sm">No active sessions</Typography>
      <Typography level="body-sm" textColor="text.tertiary" sx={{ maxWidth: 360 }}>
        Sessions waiting on an approval or an answer, failed turns, unread replies and running sessions show here, from
        every place.
      </Typography>
    </Stack>
  );
}

function BoardSection({
  group,
  now,
  decisions,
  onOpen,
  onMarkRead,
}: {
  group: BoardGroup;
  now: number;
  decisions: BoardDecisions;
  onOpen(sessionId: string): void;
  onMarkRead(sessionId: string): void;
}) {
  const headingId = `agents-place-group-${group.key}`;
  const hasProjects = group.projects.some(({ project }) => project);
  return (
    <Box component="section" aria-labelledby={headingId} data-testid={`agents-place-group-${group.key}`}>
      <Stack direction="row" alignItems="center" spacing={1} useFlexGap flexWrap="wrap" sx={{ mb: 0.75 }}>
        <Typography id={headingId} level="title-sm" textColor="text.secondary">
          {group.label}
        </Typography>
        <Chip size="sm" variant="soft" color={stateJoyColor(GROUP_STATE[group.key])}>
          {group.entries.length}
        </Chip>
        {group.key === 'finished' && (
          <Button
            size="sm"
            variant="outlined"
            color="neutral"
            onClick={() => group.entries.forEach(entry => onMarkRead(entry.id))}
            data-testid="agents-place-mark-finished-read-btn"
          >
            Mark all as read
          </Button>
        )}
      </Stack>
      <List
        variant="outlined"
        sx={{
          borderRadius: 'md',
          '--List-padding': '0px',
          '--ListItem-paddingY': '0px',
          overflow: 'hidden',
          // Rows and project headers run edge to edge; only the list's own corners are rounded.
          '& > li, & > li > [role="button"]': { borderRadius: 0 },
          '& > li + li': { borderTop: '1px solid', borderColor: 'divider' },
        }}
      >
        {/* One flat list, not one per project: a row that changes project keeps its half-given answer. */}
        {group.projects.flatMap(({ project, entries }) => [
          ...(hasProjects ? [<ProjectHeader key={`project:${project?.key ?? ''}`} project={project} />] : []),
          ...entries.map(entry => (
            <ListItem key={entry.id} sx={{ flexDirection: 'column', alignItems: 'stretch', gap: 0 }}>
              <BoardRow entry={entry} now={now} asking={decisions.shownFor(entry.id).length > 0} onOpen={onOpen} />
              {entry.group === 'waiting' && <EntryRequests entry={entry} decisions={decisions} onOpen={onOpen} />}
            </ListItem>
          )),
        ])}
      </List>
    </Box>
  );
}

function ProjectHeader({ project }: { project: BoardProject | undefined }) {
  const name = project?.name ?? 'No project';
  return (
    <ListItem sx={{ minHeight: 0, px: 1.5, py: 0.75, bgcolor: 'background.level1' }} data-testid="agents-place-project">
      <Typography level="body-xs" fontWeight="lg" textColor="text.secondary" noWrap title={project?.directory ?? name}>
        {name}
      </Typography>
    </ListItem>
  );
}

/** What a waiting session asks, each request with the card its own conversation answers it with. */
function EntryRequests({
  entry,
  decisions,
  onOpen,
}: {
  entry: BoardEntry;
  decisions: BoardDecisions;
  onOpen(sessionId: string): void;
}) {
  const shown = decisions.shownFor(entry.id);
  const error = decisions.errors.get(entry.id);
  if (shown.length === 0 && !error) return null;
  return (
    <Stack spacing={1} sx={{ minWidth: 0, pb: 1.25 }} data-testid={`agents-place-entry-requests-${entry.id}`}>
      {error && (
        <Typography level="body-xs" color="danger" data-testid={`agents-place-entry-error-${entry.id}`}>
          Could not load what it is waiting on: {error}
        </Typography>
      )}
      {shown.map(({ decision, answeredElsewhere }) => (
        <DecisionCard
          key={decisionKey(decision)}
          decision={decision}
          asker={{ name: entry.title, path: [] }}
          showAsker={false}
          answeredElsewhere={answeredElsewhere}
          onOpenDetails={onOpen}
          onSettled={() => decisions.refresh(entry.id)}
          onActed={() => decisions.markActed(decision)}
          onStale={() => decisions.markStale(decision)}
        />
      ))}
    </Stack>
  );
}

function BoardRow({
  entry,
  now,
  asking,
  onOpen,
}: {
  entry: BoardEntry;
  now: number;
  /** Its requests are drawn below, so the line describing them is left out. */
  asking: boolean;
  onOpen(sessionId: string): void;
}) {
  const Icon = MODE_ICON[entry.mode];
  const when = timeAgo(entry.updatedAt, now);
  return (
    <ListItemButton
      onClick={() => onOpen(entry.id)}
      aria-label={`Open ${entry.title} in ${MODE_LABEL[entry.mode]}`}
      sx={{ alignItems: 'flex-start', gap: 1.25, py: 1.25, px: 1.5 }}
      data-testid={`agents-place-entry-${entry.id}`}
    >
      <Box sx={{ color: 'text.tertiary', pt: 0.25, flexShrink: 0, display: 'flex' }} title={MODE_LABEL[entry.mode]}>
        <Icon />
      </Box>
      <Box sx={{ flex: 1, minWidth: 0 }}>
        <Stack direction="row" alignItems="baseline" spacing={1}>
          <Typography level="title-sm" noWrap sx={{ flex: 1, minWidth: 0 }} title={entry.title}>
            {entry.title}
          </Typography>
          {when && (
            <Typography level="body-xs" textColor="text.tertiary" sx={{ flexShrink: 0 }}>
              {when}
            </Typography>
          )}
        </Stack>
        {entry.context && (
          <Typography level="body-xs" textColor="text.tertiary" noWrap title={entry.context}>
            {entry.context}
          </Typography>
        )}
        {entry.detail && !asking && (
          <Typography
            level="body-sm"
            textColor="text.secondary"
            sx={{
              mt: 0.25,
              display: '-webkit-box',
              WebkitLineClamp: 2,
              WebkitBoxOrient: 'vertical',
              overflow: 'hidden',
              overflowWrap: 'anywhere',
            }}
            data-testid={`agents-place-entry-detail-${entry.id}`}
          >
            {entry.detail}
          </Typography>
        )}
      </Box>
    </ListItemButton>
  );
}
