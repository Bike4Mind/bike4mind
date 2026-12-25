import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import Box from '@mui/joy/Box';
import Button from '@mui/joy/Button';
import CircularProgress from '@mui/joy/CircularProgress';
import Stack from '@mui/joy/Stack';
import Typography from '@mui/joy/Typography';
import type { TownApi, TownArtifact, TownChat, TownPage, TownPrepared, TownSession, TownUser } from '@shared/town';
import { TownFrame, type TownFocus } from './TownFrame';

/** How long the page may take to say it is ready once its files are on disk. */
export const TOWN_READY_TIMEOUT_MS = 30_000;

type Failure = Extract<TownPrepared, { ok: false }>;
type Phase =
  { kind: 'preparing' } | { kind: 'starting' | 'ready'; page: TownPage } | { kind: 'failed'; failure: Failure };

const FAILURE_TITLE: Record<Failure['kind'], string> = {
  'signed-out': 'You are signed out',
  'needs-update': 'Update to open the Town',
  failed: 'The Town did not open',
};

const failed = (error: string): Phase => ({ kind: 'failed', failure: { ok: false, kind: 'failed', error } });

export interface TownPlaceProps {
  api: TownApi;
  user: TownUser;
  sessions: TownSession[];
  chats: TownChat[];
  artifacts: TownArtifact[];
  /** False while the user is in another place; the page stays mounted, paused, for a while (see ChatShell). */
  active: boolean;
  onOpenSession(sessionId: string): void;
  onOpenArtifact(artifactId: string): void;
  /** Opens Customize on its Connectors tab. */
  onOpenConnectors(): void;
  /** Something to show on the page, once it can. */
  focus: TownFocus | null;
  onFocused(found: boolean): void;
}

/** The Town place: the server's own page in a sealed frame, or why it is not on screen. */
export function TownPlace({ active, ...shown }: TownPlaceProps) {
  const { api } = shown;
  const [attempt, setAttempt] = useState(0);
  const [phase, setPhase] = useState<Phase>({ kind: 'preparing' });
  const windowVisible = useWindowVisible();
  const cameFrom = useRef<Element | null>(null);
  useLayoutEffect(() => {
    if (active) cameFrom.current = document.activeElement;
  }, [active]);

  useEffect(() => {
    let live = true;
    setPhase({ kind: 'preparing' });
    api.prepare().then(
      prepared =>
        live &&
        setPhase(prepared.ok ? { kind: 'starting', page: prepared.page } : { kind: 'failed', failure: prepared }),
      () => live && setPhase(failed('The Town could not be opened.'))
    );
    return () => {
      live = false;
    };
  }, [api, attempt]);

  useEffect(() => {
    if (phase.kind !== 'starting') return;
    const timer = setTimeout(() => setPhase(failed('The Town took too long to start.')), TOWN_READY_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [phase.kind]);

  const waiting = phase.kind === 'preparing' || phase.kind === 'starting';
  return (
    <Box
      sx={{ position: 'relative', display: 'flex', flex: 1, minWidth: 0, minHeight: 0, bgcolor: 'background.body' }}
      data-testid="town-place"
    >
      {(phase.kind === 'starting' || phase.kind === 'ready') && (
        <TownFrame
          key={attempt}
          {...shown}
          page={phase.page}
          active={active}
          cameFrom={cameFrom}
          visible={active && windowVisible}
          onReady={() => setPhase({ kind: 'ready', page: phase.page })}
        />
      )}
      {waiting && (
        <Notice testId="town-loading">
          <CircularProgress size="sm" aria-label="Opening the Town" />
          <Typography level="body-sm" textColor="text.tertiary">
            Opening the Town
          </Typography>
        </Notice>
      )}
      {phase.kind === 'failed' && (
        <Notice testId={`town-${phase.failure.kind}`}>
          <Typography level="title-md">{FAILURE_TITLE[phase.failure.kind]}</Typography>
          <Typography level="body-sm" textColor="text.tertiary">
            {phase.failure.error}
          </Typography>
          {phase.failure.kind === 'failed' && (
            <Button
              size="sm"
              variant="outlined"
              color="neutral"
              onClick={() => setAttempt(current => current + 1)}
              data-testid="town-retry-btn"
            >
              Retry
            </Button>
          )}
        </Notice>
      )}
    </Box>
  );
}

function Notice({ testId, children }: { testId: string; children: ReactNode }) {
  return (
    <Stack
      role="status"
      spacing={1}
      sx={{
        position: 'absolute',
        inset: 0,
        px: 2,
        textAlign: 'center',
        alignItems: 'center',
        justifyContent: 'center',
        bgcolor: 'background.body',
      }}
      data-testid={testId}
    >
      {children}
    </Stack>
  );
}

function useWindowVisible(): boolean {
  const [visible, setVisible] = useState(() => document.visibilityState !== 'hidden');
  useEffect(() => {
    const onChange = () => setVisible(document.visibilityState !== 'hidden');
    document.addEventListener('visibilitychange', onChange);
    return () => document.removeEventListener('visibilitychange', onChange);
  }, []);
  return visible;
}
