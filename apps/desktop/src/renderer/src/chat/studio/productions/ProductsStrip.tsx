import { useState } from 'react';
import Box from '@mui/joy/Box';
import Button from '@mui/joy/Button';
import Modal from '@mui/joy/Modal';
import ModalDialog from '@mui/joy/ModalDialog';
import Stack from '@mui/joy/Stack';
import Switch from '@mui/joy/Switch';
import Tooltip from '@mui/joy/Tooltip';
import Typography from '@mui/joy/Typography';
import type { MarketingProduct, MarketingProductStatus, MarketingState } from '@shared/marketing';
import { studioColor, studioPanelSx, studioRadius } from '../design/studioTokens';
import type { MarketingAct } from './useMarketing';

const BRAND_FILE_PATH = '.bike4mind/marketing/brand.md';

export const STATUS_LABEL: Record<MarketingProductStatus, string> = {
  'needs-setup': 'Needs setup',
  'commands-unapproved': 'Commands need your review',
  'commands-changed': 'Commands changed, review again',
  ready: 'Ready',
  running: 'Making posts',
  'backing-off': 'Waiting after a failed run',
  paused: 'Paused',
};

/** The statuses where the commands are approved, so the product can be run. */
export const APPROVED_STATUSES: readonly MarketingProductStatus[] = ['ready', 'running', 'backing-off', 'paused'];

const formatWhen = (iso: string) =>
  new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });

/** Why Make posts is off for this product, or null when it can run. */
export function makePostsBlockedReason(product: MarketingProduct, state: MarketingState): string | null {
  if (state.activeRun) return 'Another run is in progress. Wait for it to finish.';
  if (product.draftsToday >= product.maxDraftsPerDay) {
    return `Daily limit reached (${product.draftsToday} of ${product.maxDraftsPerDay} drafts today).`;
  }
  if (product.status === 'needs-setup') return 'Set this project up first.';
  if (product.status === 'commands-unapproved' || product.status === 'commands-changed') {
    return 'Review the commands first.';
  }
  return null;
}

export type OpenBrandFile = (path: string) => Promise<{ ok: true } | { ok: false; error: string }>;

function CommandsDialog({
  product,
  act,
  onClose,
}: {
  product: MarketingProduct;
  act: MarketingAct;
  onClose: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const pending = product.pendingApproval;
  const lines = pending
    ? [
        ...(pending.commands.install ? [pending.commands.install] : []),
        pending.commands.start,
        pending.commands.seed,
        ...pending.commands.toolchain,
      ]
    : [];

  const approve = async () => {
    if (!pending) return;
    setBusy(true);
    setMessage(null);
    const result = await act('approveCommands', { productId: product.id, hash: pending.hash });
    setBusy(false);
    if (result.ok) return onClose();
    setMessage(result.message);
    // The commands moved under the dialog: reload them so the next Approve covers what is shown.
    if (result.message.startsWith('The commands changed')) await act('state');
  };

  return (
    <Modal open onClose={onClose}>
      <ModalDialog sx={{ maxWidth: 640, width: '100%' }} data-testid="studio-products-commands-dialog">
        <Typography level="title-md">Review commands for {product.name}</Typography>
        <Typography level="body-sm" sx={{ color: studioColor('text-secondary') }}>
          These commands run on your computer outside the sandbox when a run starts.
        </Typography>
        {lines.length === 0 ? (
          <Typography level="body-sm">There are no commands to review.</Typography>
        ) : (
          <Stack
            spacing={0.5}
            sx={{
              p: 1.25,
              maxHeight: 280,
              overflow: 'auto',
              borderRadius: studioRadius('md'),
              border: `1px solid ${studioColor('hairline')}`,
              bgcolor: studioColor('sunken'),
            }}
          >
            {lines.map((line, index) => (
              <Box
                key={`${index}-${line}`}
                component="code"
                sx={{ fontFamily: 'monospace', fontSize: 12, whiteSpace: 'pre-wrap', wordBreak: 'break-all' }}
                data-testid="studio-products-command-line"
              >
                {line}
              </Box>
            ))}
          </Stack>
        )}
        {message && (
          <Typography
            level="body-sm"
            sx={{ color: studioColor('danger') }}
            data-testid="studio-products-commands-error"
          >
            {message}
          </Typography>
        )}
        <Stack direction="row" spacing={1} justifyContent="flex-end">
          <Button variant="plain" color="neutral" onClick={onClose} data-testid="studio-products-commands-cancel-btn">
            Cancel
          </Button>
          <Button
            loading={busy}
            disabled={!pending}
            onClick={() => void approve()}
            data-testid="studio-products-commands-approve-btn"
          >
            Approve
          </Button>
        </Stack>
      </ModalDialog>
    </Modal>
  );
}

function ProductRow({
  product,
  state,
  act,
  openBrandFile,
  onOpenSession,
}: {
  product: MarketingProduct;
  state: MarketingState;
  act: MarketingAct;
  openBrandFile?: OpenBrandFile;
  onOpenSession?: (sessionId: string) => void;
}) {
  const [reviewing, setReviewing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const blocked = makePostsBlockedReason(product, state);
  const approved = APPROVED_STATUSES.includes(product.status);
  const commandsPending = product.status === 'commands-unapproved' || product.status === 'commands-changed';

  const run = async (send: () => Promise<{ ok: true } | { ok: false; message: string }>) => {
    setError(null);
    const result = await send();
    if (!result.ok) setError(result.message);
  };

  const makePosts = () => run(() => act('makePosts', { productId: product.id }));
  const setUp = () =>
    run(async () => {
      const result = await act('startSetup', { productId: product.id });
      if (!result.ok) return result;
      onOpenSession?.(result.value.sessionId);
      return { ok: true };
    });
  const editBrandFile = () =>
    run(async () => {
      if (!openBrandFile) return { ok: false, message: 'Open a session in this project to edit the brand file.' };
      const result = await openBrandFile(`${product.root}/${BRAND_FILE_PATH}`);
      return result.ok ? result : { ok: false, message: result.error };
    });
  const setEnabled = (enabled: boolean) => run(() => act('setProductEnabled', { productId: product.id, enabled }));

  return (
    <Stack
      spacing={0.75}
      sx={{
        px: 2,
        py: 1.5,
        borderBottom: `1px solid ${studioColor('hairline')}`,
        '&:last-of-type': { borderBottom: 0 },
      }}
      data-testid={`studio-products-row-${product.id}`}
    >
      <Stack direction="row" alignItems="center" spacing={1.5} flexWrap="wrap" useFlexGap>
        <Stack sx={{ flex: 1, minWidth: 200 }}>
          <Typography level="title-sm" noWrap sx={{ color: studioColor('text-strong') }}>
            {product.name}
          </Typography>
          <Typography
            level="body-xs"
            sx={{ color: studioColor('text-muted') }}
            data-testid={`studio-products-status-${product.id}`}
          >
            {STATUS_LABEL[product.status]}
          </Typography>
        </Stack>
        {approved && (
          <Switch
            size="sm"
            checked={product.enabled}
            onChange={event => void setEnabled(event.target.checked)}
            endDecorator="Automatic"
            slotProps={{ input: { 'aria-label': `Make posts automatically for ${product.name}` } }}
            data-testid={`studio-products-enabled-${product.id}`}
          />
        )}
        {product.status === 'needs-setup' && (
          <Button
            size="sm"
            variant="outlined"
            color="neutral"
            onClick={() => void setUp()}
            data-testid={`studio-products-setup-${product.id}`}
          >
            Set up
          </Button>
        )}
        {commandsPending && (
          <Button
            size="sm"
            variant="outlined"
            color="neutral"
            onClick={() => setReviewing(true)}
            data-testid={`studio-products-review-commands-${product.id}`}
          >
            Review commands
          </Button>
        )}
        <Button
          size="sm"
          variant="plain"
          color="neutral"
          onClick={() => void editBrandFile()}
          data-testid={`studio-products-edit-brand-${product.id}`}
        >
          Edit brand file
        </Button>
        <Tooltip title={blocked ?? undefined} placement="top">
          <span>
            <Button
              size="sm"
              disabled={blocked !== null}
              onClick={() => void makePosts()}
              sx={{ bgcolor: studioColor('accent'), '&:hover': { bgcolor: studioColor('accent-hover') } }}
              data-testid={`studio-products-make-posts-${product.id}`}
            >
              Make posts
            </Button>
          </span>
        </Tooltip>
      </Stack>
      <Typography level="body-xs" sx={{ color: studioColor('text-muted') }}>
        {product.lastRun
          ? `Last run ${formatWhen(product.lastRun.at)}: ${product.lastRun.outcome}${product.lastRun.message ? `, ${product.lastRun.message}` : ''}`
          : 'No runs yet'}
        {' - '}
        {product.nextRunAt ? `Next run ${formatWhen(product.nextRunAt)}` : 'No run scheduled'}
        {' - '}
        {product.draftsWaiting === 1 ? '1 draft waiting' : `${product.draftsWaiting} drafts waiting`}
      </Typography>
      {product.setupErrors.map(setupError => (
        <Typography
          key={setupError}
          level="body-xs"
          sx={{ color: studioColor('danger') }}
          data-testid={`studio-products-setup-error-${product.id}`}
        >
          {setupError}
        </Typography>
      ))}
      {error && (
        <Typography
          level="body-xs"
          sx={{ color: studioColor('danger') }}
          data-testid={`studio-products-error-${product.id}`}
        >
          {error}
        </Typography>
      )}
      {reviewing && <CommandsDialog product={product} act={act} onClose={() => setReviewing(false)} />}
    </Stack>
  );
}

/** The projects Desktop can make draft posts for: their status, schedule and the actions on them. */
export function ProductsStrip({
  state,
  act,
  openBrandFile,
  onOpenSession,
}: {
  state: MarketingState;
  act: MarketingAct;
  openBrandFile?: OpenBrandFile;
  onOpenSession?: (sessionId: string) => void;
}) {
  return (
    <Stack spacing={0.75} data-testid="studio-products-strip">
      <Typography level="title-sm" sx={{ color: studioColor('text-strong') }}>
        Products
      </Typography>
      {state.products.length === 0 ? (
        <Typography level="body-sm" sx={{ color: studioColor('text-secondary') }}>
          No projects yet. Trust a project that has a brand file and it shows up here.
        </Typography>
      ) : (
        <Box sx={{ ...studioPanelSx, overflow: 'hidden' }}>
          {state.products.map(product => (
            <ProductRow
              key={product.id}
              product={product}
              state={state}
              act={act}
              openBrandFile={openBrandFile}
              onOpenSession={onOpenSession}
            />
          ))}
        </Box>
      )}
    </Stack>
  );
}
