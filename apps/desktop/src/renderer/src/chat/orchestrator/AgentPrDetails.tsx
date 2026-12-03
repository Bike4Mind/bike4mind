import { createContext, useEffect, useState } from 'react';
import { Box, Button, DialogTitle, Typography } from '@mui/joy';
import type { PrActionResult, PrBarState } from '@shared/pullRequest';
import { PrStatusBar } from '../PrStatusBar';
import type { BuiltInBrowserOpener } from '../prLinks';

/** How the stage opens an agent's PR links in that agent's built-in browser; the hover popups read it. */
export const AgentPrLinkContext = createContext<((sessionId: string, url: string) => void) | undefined>(undefined);

/**
 * An agent's PR details: the PR bar with its CI menu and automations, wired to that agent's session.
 * AgentPrDialog shows it on a click and AgentPrIndicator on hover, so both read the same. It reads and
 * subscribes only while mounted, which keeps a roster of hundreds of chips free of PR traffic.
 */
export function AgentPrDetails({
  sessionId,
  title,
  titleId,
  onDismissed,
  onOpenLink,
  compact = false,
}: {
  sessionId: string;
  /** The line under the heading; the PR's own title when not given. */
  title?: string;
  titleId?: string;
  onDismissed(): void;
  onOpenLink?: BuiltInBrowserOpener;
  /** The hover card: no refresh, open or hide buttons; the dialog keeps them. */
  compact?: boolean;
}) {
  const [state, setState] = useState<PrBarState | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let live = true;
    let revision = 0;
    let reading = false;
    const unsubscribe = window.b4m.pullRequests.onStateChanged(next => {
      if (!live || next.sessionId !== sessionId) return;
      revision += 1;
      setState(next);
      setLoaded(true);
      setError(null);
    });
    // The root owns watch(); this selected-session read must never replace its watch slot.
    const read = () => {
      if (reading) return;
      reading = true;
      const startedAt = revision;
      void window.b4m.pullRequests
        .getState(sessionId)
        .then(initial => {
          if (!live) return;
          if (revision === startedAt) setState(initial);
          setLoaded(true);
          setError(null);
        })
        .catch(caught => {
          if (live && revision === startedAt) setError(caught instanceof Error ? caught.message : String(caught));
        })
        .finally(() => {
          reading = false;
        });
    };
    read();
    const timer = window.setInterval(read, 30_000);
    return () => {
      live = false;
      window.clearInterval(timer);
      unsubscribe();
    };
  }, [sessionId, attempt]);

  const action = async (run: () => Promise<PrActionResult>): Promise<PrActionResult> => {
    try {
      return await run();
    } catch (caught) {
      return { ok: false, error: caught instanceof Error ? caught.message : String(caught) };
    }
  };
  const visible = state?.binding && !state.binding.dismissed;
  return (
    <>
      <DialogTitle id={titleId} sx={{ pr: 3 }}>
        Pull request
      </DialogTitle>
      <Typography
        level="body-sm"
        textColor="text.secondary"
        data-testid="orchestrator-pr-title"
        sx={{
          minWidth: 0,
          overflow: 'hidden',
          overflowWrap: 'anywhere',
          display: '-webkit-box',
          WebkitBoxOrient: 'vertical',
          WebkitLineClamp: 3,
        }}
      >
        {title ?? (visible ? state.snapshot?.title : undefined) ?? ''}
      </Typography>
      {refreshError && (
        <Typography level="body-sm" color="danger" role="alert">
          {refreshError}
        </Typography>
      )}
      {error ? (
        <Box>
          <Typography level="body-sm" color="danger" role="alert">
            {error}
          </Typography>
          <Button data-testid="orchestrator-pr-retry" onClick={() => setAttempt(value => value + 1)}>
            Retry
          </Button>
        </Box>
      ) : !loaded ? (
        <Typography role="status" level="body-sm">
          Reading pull request...
        </Typography>
      ) : !visible ? (
        <Typography role="status" level="body-sm">
          No pull request is linked to this agent.
        </Typography>
      ) : (
        <PrStatusBar
          state={state}
          onDismiss={() =>
            action(() => window.b4m.pullRequests.dismiss(sessionId)).then(result => {
              if (result.ok) onDismissed();
              return result;
            })
          }
          onRefresh={() => {
            setRefreshError(null);
            void action(async () => {
              await window.b4m.pullRequests.refresh(sessionId);
              return { ok: true };
            }).then(result => setRefreshError(result.ok ? null : result.error));
          }}
          onSetOption={(option, enabled) => action(() => window.b4m.pullRequests.setOption(sessionId, option, enabled))}
          onOpenLink={onOpenLink}
          hideControls={compact}
        />
      )}
    </>
  );
}
