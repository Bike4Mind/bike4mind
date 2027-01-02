import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import Box from '@mui/joy/Box';
import Button from '@mui/joy/Button';
import CircularProgress from '@mui/joy/CircularProgress';
import Stack from '@mui/joy/Stack';
import Typography from '@mui/joy/Typography';
import { formatBytes } from '@shared/models';
import type {
  TownApi,
  TownArtifact,
  TownChat,
  TownOffer,
  TownPage,
  TownPrepared,
  TownSession,
  TownUser,
} from '@shared/town';
import { TownFrame, type TownFocus } from './TownFrame';

/** How long the page may take to say it is ready once its files are on disk. */
export const TOWN_READY_TIMEOUT_MS = 30_000;

/** Updates declined since the app started: the place is unloaded and reopened often, and asks about each one once. */
const declined = new Set<string>();

type Failure = Extract<TownPrepared, { ok: false; error: string }>;
type Phase =
  | { kind: 'preparing' | 'downloading' }
  /** `changed` when the server published another page after the user agreed to the last one. */
  | { kind: 'ask'; offer: TownOffer; changed?: boolean }
  | { kind: 'starting' | 'ready'; page: TownPage }
  | { kind: 'failed'; failure: Failure };
type Update = { offer: TownOffer; status: 'offered' | 'downloading' | 'failed' };

const FAILURE_TITLE: Record<Failure['kind'], string> = {
  'signed-out': 'You are signed out',
  'needs-update': 'Update to open the Town',
  failed: 'The Town did not open',
};

const failed = (error: string): Phase => ({ kind: 'failed', failure: { ok: false, kind: 'failed', error } });
const NOT_OPENED = failed('The Town could not be opened.');

function phaseOf(prepared: TownPrepared): Phase {
  if (prepared.ok) return { kind: 'starting', page: prepared.page };
  return prepared.kind === 'ask' ? { kind: 'ask', offer: prepared.offer } : { kind: 'failed', failure: prepared };
}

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
  /** The user chose not to download the page. */
  onDecline(): void;
  /** Something to show on the page, once it can. */
  focus: TownFocus | null;
  onFocused(found: boolean): void;
}

/** The Town place: the server's own page in a sealed frame, the question before its download, or why it is not shown. */
export function TownPlace({ active, onDecline, ...shown }: TownPlaceProps) {
  const { api } = shown;
  const [attempt, setAttempt] = useState(0);
  const [phase, setPhase] = useState<Phase>({ kind: 'preparing' });
  const [update, setUpdate] = useState<Update | null>(null);
  /** Counts the pages opened, so an updated one gets a new frame. */
  const [opened, setOpened] = useState(0);
  const windowVisible = useWindowVisible();
  const cameFrom = useRef<Element | null>(null);
  useLayoutEffect(() => {
    if (active) cameFrom.current = document.activeElement;
  }, [active]);

  const show = useCallback((prepared: TownPrepared) => {
    setPhase(phaseOf(prepared));
    const offer = prepared.ok ? prepared.update : undefined;
    setUpdate(offer && !declined.has(offer.id) ? { offer, status: 'offered' } : null);
    setOpened(count => count + 1);
  }, []);

  useEffect(() => {
    let live = true;
    setPhase({ kind: 'preparing' });
    setUpdate(null);
    api.prepare().then(
      prepared => live && show(prepared),
      () => live && setPhase(NOT_OPENED)
    );
    return () => {
      live = false;
    };
  }, [api, attempt, show]);

  const download = (offer: TownOffer) => {
    setPhase({ kind: 'downloading' });
    api.download(offer.id).then(
      prepared => {
        show(prepared);
        if (!prepared.ok && prepared.kind === 'ask') setPhase({ ...prepared, changed: true });
      },
      () => setPhase(NOT_OPENED)
    );
  };

  /** The page on screen stays there until the new one is on disk. */
  const replace = async (offer: TownOffer) => {
    setUpdate({ offer, status: 'downloading' });
    const prepared = await api.download(offer.id).catch(() => null);
    if (prepared && (prepared.ok ? !prepared.update : prepared.kind === 'ask')) return show(prepared);
    const next = prepared?.ok ? prepared.update : undefined;
    setUpdate(next && next.id !== offer.id ? { offer: next, status: 'offered' } : { offer, status: 'failed' });
  };

  const decline = (offer: TownOffer) => {
    declined.add(offer.id);
    setUpdate(null);
  };

  useEffect(() => {
    if (phase.kind !== 'starting') return;
    const timer = setTimeout(() => setPhase(failed('The Town took too long to start.')), TOWN_READY_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [phase.kind]);

  const waiting = phase.kind === 'preparing' || phase.kind === 'downloading' || phase.kind === 'starting';
  const waitingFor = phase.kind === 'downloading' ? 'Downloading the Town' : 'Opening the Town';
  return (
    <Box
      sx={{ display: 'flex', flexDirection: 'column', flex: 1, minWidth: 0, minHeight: 0, bgcolor: 'background.body' }}
      data-testid="town-place"
    >
      {update && (
        <UpdateBar
          update={update}
          onUpdate={() => void replace(update.offer)}
          onDismiss={() => decline(update.offer)}
        />
      )}
      <Box sx={{ position: 'relative', display: 'flex', flex: 1, minHeight: 0 }}>
        {(phase.kind === 'starting' || phase.kind === 'ready') && (
          <TownFrame
            key={opened}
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
            <CircularProgress size="sm" aria-label={waitingFor} />
            <Typography level="body-sm" textColor="text.tertiary">
              {waitingFor}
            </Typography>
          </Notice>
        )}
        {phase.kind === 'ask' && (
          <Notice testId="town-ask">
            <Typography level="title-md">Download the Town?</Typography>
            <Typography level="body-sm" textColor="text.tertiary" sx={{ maxWidth: '26rem', overflowWrap: 'anywhere' }}>
              {phase.changed && 'The page changed on the server just now, so nothing was downloaded. '}
              The Town is a page from {phase.offer.server}. It is code that runs inside this app. The download is{' '}
              {sizeOf(phase.offer)}, and it starts only if you choose Download.
            </Typography>
            <Stack direction="row" spacing={1}>
              <Button size="sm" variant="plain" color="neutral" onClick={onDecline} data-testid="town-decline-btn">
                Not now
              </Button>
              <Button size="sm" onClick={() => download(phase.offer)} data-testid="town-download-btn">
                Download
              </Button>
            </Stack>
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
    </Box>
  );
}

const sizeOf = ({ bytes }: TownOffer) => (bytes === 0 ? '0 KB' : formatBytes(bytes));

function UpdateBar({ update, onUpdate, onDismiss }: { update: Update; onUpdate(): void; onDismiss(): void }) {
  const { offer, status } = update;
  return (
    <Stack
      direction="row"
      role="status"
      spacing={1}
      sx={{ alignItems: 'center', px: 2, py: 0.75, borderBottom: '1px solid', borderColor: 'divider' }}
      data-testid="town-update"
    >
      <Typography level="body-sm" sx={{ flex: 1, minWidth: 0, overflowWrap: 'anywhere' }}>
        {status === 'downloading'
          ? 'Downloading the new version of the Town'
          : status === 'failed'
            ? 'The download did not finish. You can keep using this version of the Town.'
            : `${offer.server} has a new version of the Town (${sizeOf(offer)}). You can keep using this one.`}
      </Typography>
      {status === 'downloading' ? (
        <CircularProgress size="sm" aria-label="Downloading the new version of the Town" />
      ) : (
        <>
          <Button size="sm" variant="plain" color="neutral" onClick={onDismiss} data-testid="town-update-dismiss-btn">
            Not now
          </Button>
          <Button size="sm" onClick={onUpdate} data-testid="town-update-btn">
            {status === 'failed' ? 'Try again' : 'Update'}
          </Button>
        </>
      )}
    </Stack>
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
