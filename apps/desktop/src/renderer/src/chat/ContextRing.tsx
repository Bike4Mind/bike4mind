import { useEffect, useState } from 'react';
import Box from '@mui/joy/Box';
import CircularProgress from '@mui/joy/CircularProgress';
import Stack from '@mui/joy/Stack';
import Tooltip from '@mui/joy/Tooltip';
import { isLocalModel, type ChatPromptCacheStamp } from '@shared/chat';
import {
  cacheLine,
  coldAt,
  contextLine,
  contextRingValue,
  contextTooltip,
  showColdDot,
  type CacheStatus,
} from './contextStatus';
import { promptCacheExpiresAt } from './modelSwitchCost';
import { describeUsage, type ComposerUsage } from './statusLine';
import { useShowDollarCosts } from './costDisplay';
import { useLoadedModelState } from './useLoadedModelState';
import {
  ContextSizeAction,
  isComputerOllamaModel,
  useLocalContextLink,
  useOpenLocalContextSettings,
} from './localContextLink';

/** Re-renders once a second while `active`, so a countdown in an open tooltip stays live. */
function useSecondTick(active: boolean): void {
  const [, setTick] = useState(0);
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => setTick(tick => tick + 1), 1000);
    return () => clearInterval(timer);
  }, [active]);
}

const MAX_TIMEOUT_MS = 2 ** 31 - 1;

/** Re-renders once when `at` passes, so the ring notices a cache going cold while its tooltip is closed. */
function useRerenderAt(at: number | null): void {
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (at === null) return;
    const remaining = at - Date.now();
    if (remaining <= 0) return;
    // Each fire re-renders and re-arms until the clock really passes `at`; a timer can fire a
    // millisecond early, and setTimeout cannot wait longer than MAX_TIMEOUT_MS.
    const timer = setTimeout(() => setTick(count => count + 1), Math.min(remaining, MAX_TIMEOUT_MS));
    return () => clearTimeout(timer);
  }, [at, tick]);
}

/**
 * The composer's context ring: how full the conversation's context is, and in the tooltip what is
 * known about its cache. Cloud models count down the last reply's prompt-cache stamp; local
 * Ollama models report whether the model is loaded. Nothing is said about the cache mid-turn.
 * A cold cache after an earlier reply also puts an amber dot in the ring's center. For this
 * computer's Ollama models the tooltip also says where to change the context size.
 *
 * It is the row's one standing indicator, so the tooltip also carries the credit balance. The
 * composer's own credits ring only appears once the allowance runs low (see Composer).
 */
export function ContextRing({
  tokens,
  limit,
  modelId,
  promptCache,
  streaming,
  hasReply,
  usage,
  localSettings = true,
}: {
  tokens: number | null;
  limit: number | null;
  modelId: string | null;
  /** The latest settled reply's stamp; only counts down while it was written for `modelId`. */
  promptCache: ChatPromptCacheStamp | undefined;
  streaming: boolean;
  /** Whether the conversation has an assistant reply for the cache to have been warmed by. */
  hasReply: boolean;
  usage?: ComposerUsage | null;
  /** The Settings panel only changes models running on the renderer's host. */
  localSettings?: boolean;
}) {
  const local = !!modelId && isLocalModel(modelId);
  const canHaveSettings = localSettings && isComputerOllamaModel(modelId);
  const target = useLocalContextLink(localSettings ? modelId : null);
  const openSettings = useOpenLocalContextSettings();
  const loaded = useLoadedModelState(local ? modelId : null, !streaming);
  const [triggerOpen, setTriggerOpen] = useState(false);
  const [overTip, setOverTip] = useState(false);
  const open = triggerOpen || overTip;
  const showDollars = useShowDollarCosts();
  useSecondTick(open);

  const expiresAt = promptCache && promptCache.model === modelId ? promptCacheExpiresAt(promptCache) : null;
  let status: CacheStatus | null = null;
  if (!streaming && local && loaded.state) status = { kind: 'local', state: loaded.state };
  else if (!streaming && !local && expiresAt !== null) status = { kind: 'cloud', expiresAt };

  useRerenderAt(coldAt(status, Date.now()));

  const now = Date.now();
  const ring = contextRingValue(tokens, limit);
  const cache = cacheLine(status, now, tokens);
  const cold = showColdDot(status, now, { streaming, hasReply });
  const credits = usage ? describeUsage(usage, showDollars) : null;
  const title = [contextTooltip(tokens, limit, cache), credits].filter(Boolean).join('\n\n');
  const label = cold && cache ? `${contextLine(tokens, limit)}. ${cache}` : contextLine(tokens, limit);

  return (
    <Tooltip
      title={
        <Stack gap={0.5} onMouseEnter={() => setOverTip(true)} onMouseLeave={() => setOverTip(false)}>
          <span data-testid="composer-context-tooltip">{title}</span>
          <ContextSizeAction target={target} tabIndex={-1} />
        </Stack>
      }
      open={open}
      describeChild={canHaveSettings}
      placement="top"
      variant="soft"
      size="sm"
      // Time for the pointer to cross from the ring into the tooltip and reach its link.
      leaveDelay={target === 'settings' ? 300 : undefined}
      onOpen={() => {
        setTriggerOpen(true);
        loaded.refresh();
      }}
      onClose={event => {
        setTriggerOpen(false);
        if ('key' in event && event.key === 'Escape') setOverTip(false);
      }}
      slotProps={{ root: { open, role: target === 'settings' ? 'group' : 'tooltip' } }}
      // The pointer must be able to reach the action on the portalled content.
      sx={{ whiteSpace: 'pre-line', maxWidth: 360, pointerEvents: target === 'settings' ? 'auto' : undefined }}
    >
      <Box
        component={canHaveSettings ? 'button' : 'div'}
        type={canHaveSettings ? 'button' : undefined}
        tabIndex={0}
        aria-label={canHaveSettings ? (target === 'settings' ? `${label}. Change context size` : label) : undefined}
        aria-disabled={canHaveSettings && target !== 'settings' ? true : undefined}
        onClick={target === 'settings' ? openSettings : undefined}
        sx={{
          display: 'inline-flex',
          position: 'relative',
          border: 0,
          p: 0,
          backgroundColor: 'transparent',
          cursor: target === 'settings' ? 'pointer' : undefined,
        }}
        data-testid="composer-context"
      >
        <CircularProgress
          determinate
          value={ring.arc}
          color={ring.color}
          sx={{
            '--CircularProgress-size': '14px',
            '--CircularProgress-trackThickness': '2px',
            '--CircularProgress-progressThickness': '2px',
            ...(ring.percent === null ? { opacity: 0.5 } : {}),
          }}
          aria-label={label}
          data-testid="composer-context-ring"
        />
        {cold && (
          <Box
            aria-hidden
            data-testid="composer-context-cold"
            sx={{
              position: 'absolute',
              top: '50%',
              left: '50%',
              width: 6,
              height: 6,
              transform: 'translate(-50%, -50%)',
              borderRadius: '50%',
              bgcolor: 'warning.solidBg',
            }}
          />
        )}
      </Box>
    </Tooltip>
  );
}
