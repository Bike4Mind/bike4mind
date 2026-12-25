import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import Alert from '@mui/joy/Alert';
import Box from '@mui/joy/Box';
import Button from '@mui/joy/Button';
import Chip from '@mui/joy/Chip';
import CircularProgress from '@mui/joy/CircularProgress';
import Dropdown from '@mui/joy/Dropdown';
import IconButton from '@mui/joy/IconButton';
import Link from '@mui/joy/Link';
import Menu from '@mui/joy/Menu';
import MenuButton from '@mui/joy/MenuButton';
import MenuItem from '@mui/joy/MenuItem';
import Sheet from '@mui/joy/Sheet';
import Stack from '@mui/joy/Stack';
import Typography from '@mui/joy/Typography';
import type { SlackConnectorError, SlackConnectorState } from '@shared/connectors';
import { SlackLogo } from './connectorLogos';
import { ExternalLink } from './ExternalLink';
import { ChevronIcon, ExternalLinkIcon, MoreIcon, WarningIcon } from './icons';
import { useConnectors } from './useConnectors';
import { VISUALLY_HIDDEN } from '../visuallyHidden';

const SLACK_BLURB = 'Read messages and threads, search channels, and post as you.';
const SLACK_ADMIN_GUIDE_URL = 'https://docs.bike4mind.com/features/integrations/slack-admin-guide';
/** Connecting changes what the app can reach, so the assistant's own app_* tools may not do it. */
const NO_DRIVE = 'the connector settings';

const ERRORS: Record<Exclude<SlackConnectorError, 'workspace-not-installed'>, string> = {
  cancelled: 'You cancelled in Slack. Connect again when you are ready.',
  'timed-out': 'Did not hear back from Slack. If you finished in the browser, try again.',
  'already-linked': 'This Slack account is already linked to another Bike4Mind account.',
  failed: 'Could not connect to Slack. Try again.',
  'check-failed': 'Could not connect to Slack. Try again.',
  'disconnect-failed': 'Could not disconnect Slack. Try again.',
};

interface ConnectorRowProps {
  id: string;
  name: string;
  icon: ReactNode;
  line: string;
  /** The line says what state the connector is in, not what it can do. */
  lineIsState?: boolean;
  chips?: ReactNode;
  actions?: ReactNode;
  children?: ReactNode;
}

/** One managed connector: what it is, its state, and the action for that state at the end of the row. */
function ConnectorRow({ id, name, icon, line, lineIsState, chips, actions, children }: ConnectorRowProps) {
  const chipsId = useId();
  return (
    <Sheet
      variant="outlined"
      role="group"
      aria-label={name}
      aria-describedby={chips ? chipsId : undefined}
      sx={{ p: 1.25, borderRadius: 'sm' }}
      data-testid="connector-row"
      data-connector={id}
    >
      <Stack direction="row" useFlexGap sx={{ alignItems: 'center', gap: 1.25, flexWrap: 'wrap' }}>
        <Sheet
          variant="outlined"
          sx={{
            width: 34,
            height: 34,
            borderRadius: 'sm',
            flexShrink: 0,
            display: 'grid',
            placeItems: 'center',
            bgcolor: 'background.surface',
          }}
        >
          {icon}
        </Sheet>
        <Box sx={{ flex: '1 1 14rem', minWidth: 0 }}>
          <Typography level="title-sm">{name}</Typography>
          <Typography
            level="body-xs"
            textColor={lineIsState ? 'text.secondary' : 'text.tertiary'}
            sx={{ overflowWrap: 'anywhere' }}
            data-testid="connector-line"
          >
            {line}
          </Typography>
        </Box>
        <Stack direction="row" sx={{ alignItems: 'center', gap: 0.75, marginLeft: 'auto' }}>
          {chips && (
            <Stack id={chipsId} direction="row" sx={{ gap: 0.75 }}>
              {chips}
            </Stack>
          )}
          {actions}
        </Stack>
      </Stack>
      {children && <Box sx={{ mt: 1.25 }}>{children}</Box>}
    </Sheet>
  );
}

function Notice({ color, children }: { color: 'neutral' | 'danger'; children: ReactNode }) {
  return (
    <Alert size="sm" variant="soft" color={color} startDecorator={<WarningIcon />} data-testid="connector-notice">
      <div>{children}</div>
    </Alert>
  );
}

function SlackNotice({ state }: { state: SlackConnectorState }) {
  if (state.status === 'workspace-not-installed' || state.error === 'workspace-not-installed') {
    return (
      <Notice color="neutral">
        Bike4Mind is not added to that Slack workspace yet. Ask your workspace admin to add it, then try again.{' '}
        <ExternalLink href={SLACK_ADMIN_GUIDE_URL} testId="connector-admin-guide-link">
          Admin setup guide <ExternalLinkIcon />
        </ExternalLink>
      </Notice>
    );
  }
  if (!state.error) return null;
  return <Notice color={state.error === 'cancelled' ? 'neutral' : 'danger'}>{ERRORS[state.error]}</Notice>;
}

function McpLink({ onOpenMcp }: { onOpenMcp: () => void }) {
  return (
    <Link component="button" level="body-xs" onClick={onOpenMcp} data-testid="connectors-mcp-link">
      MCP
    </Link>
  );
}

const connectedOn = (iso: string) =>
  new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });

function slackLine(state: SlackConnectorState): { line: string; lineIsState?: boolean } {
  switch (state.status) {
    case 'checking':
      return { line: 'Checking connection...' };
    case 'waiting':
      return { line: 'Finish in your browser. This page updates when Slack is done.', lineIsState: true };
    case 'connected': {
      const parts = [
        state.workspaceName,
        state.workspaceDomain && `${state.workspaceDomain}.slack.com`,
        state.displayName && `signed in as ${state.displayName}`,
      ].filter(Boolean);
      return { line: parts.length > 0 ? parts.join(' \u00b7 ') : SLACK_BLURB };
    }
    case 'needs-reconnect':
      return {
        line: `Slack signed you out${state.workspaceName ? ` of ${state.workspaceName}` : ''}. Reconnect to keep using it.`,
        lineIsState: true,
      };
    case 'not-set-up':
      return { line: 'This Bike4Mind server has no Slack app yet.', lineIsState: true };
    case 'signed-out':
      return { line: 'Sign in to Bike4Mind to connect Slack.', lineIsState: true };
    default:
      return { line: SLACK_BLURB };
  }
}

function SlackRow({
  state,
  onAnnounce,
  onOpenMcp,
}: {
  state: SlackConnectorState;
  onAnnounce: (message: string) => void;
  onOpenMcp: () => void;
}) {
  const bridge = window.b4m.connectors.slack;
  const { status, tools } = state;
  const [open, setOpen] = useState(false);
  const row = useRef<HTMLDivElement | null>(null);
  /** The user was last on a control of this row, which a change of state may have taken away. */
  const hadFocus = useRef(false);
  const before = useRef(status);

  useEffect(() => {
    const arrived = before.current === 'waiting' && status === 'connected';
    if (before.current === status) return;
    before.current = status;
    if (status !== 'connected') setOpen(false);
    if (arrived) onAnnounce(state.workspaceName ? `Slack connected to ${state.workspaceName}.` : 'Slack connected.');
    if ((arrived || hadFocus.current) && document.activeElement === document.body) {
      row.current?.querySelector<HTMLElement>('button')?.focus();
    }
  }, [status, state.workspaceName, onAnnounce]);

  const connect = () => void bridge.connect();
  const disconnect = () => {
    void bridge.disconnect().then(gone => gone && onAnnounce('Slack disconnected.'));
  };
  const connectButton = (label: string, variant: 'solid' | 'outlined' = 'solid', onClick = connect) => (
    <Button
      size="sm"
      variant={variant}
      color={variant === 'solid' ? 'primary' : 'neutral'}
      onClick={onClick}
      data-agent-no-drive={NO_DRIVE}
      data-testid="connector-connect-btn"
    >
      {label}
    </Button>
  );
  const menu = (reconnect: boolean) => (
    <Dropdown>
      <MenuButton
        slots={{ root: IconButton }}
        slotProps={{ root: { size: 'sm', variant: 'plain', color: 'neutral', 'data-testid': 'connector-menu-btn' } }}
        aria-label="Slack options"
      >
        <MoreIcon />
      </MenuButton>
      <Menu size="sm" placement="bottom-end" data-agent-no-drive={NO_DRIVE}>
        {reconnect && (
          <MenuItem onClick={connect} data-testid="connector-reconnect-item">
            Reconnect
          </MenuItem>
        )}
        <MenuItem color="danger" onClick={disconnect} data-testid="connector-disconnect-item">
          Disconnect
        </MenuItem>
      </Menu>
    </Dropdown>
  );
  const unavailable = (
    <Chip size="sm" variant="soft" color="neutral" data-testid="connector-status-chip">
      Not available
    </Chip>
  );

  const parts: { chips?: ReactNode; actions?: ReactNode } = (() => {
    switch (status) {
      case 'checking':
        return { actions: <CircularProgress size="sm" aria-label="Checking connection" /> };
      case 'waiting':
        return {
          actions: (
            <>
              <CircularProgress size="sm" aria-label="Waiting for Slack" />
              <Button
                size="sm"
                variant="plain"
                color="neutral"
                onClick={() => void bridge.reopen()}
                data-testid="connector-reopen-btn"
              >
                Reopen page
              </Button>
              <Button
                size="sm"
                variant="outlined"
                color="neutral"
                onClick={() => void bridge.cancel()}
                data-testid="connector-cancel-btn"
              >
                Cancel
              </Button>
            </>
          ),
        };
      case 'connected':
        return {
          chips: (
            <>
              <Chip size="sm" variant="soft" color="success" data-testid="connector-status-chip">
                Connected
              </Chip>
              <Chip size="sm" variant="outlined" color="neutral" data-testid="connector-tools-chip">
                {tools.length === 1 ? '1 tool' : `${tools.length} tools`}
              </Chip>
            </>
          ),
          actions: (
            <>
              {menu(true)}
              <IconButton
                size="sm"
                variant="plain"
                color="neutral"
                aria-label={open ? 'Hide details' : 'Show details'}
                aria-expanded={open}
                onClick={() => setOpen(current => !current)}
                data-testid="connector-expand-btn"
              >
                <ChevronIcon open={open} />
              </IconButton>
            </>
          ),
        };
      case 'needs-reconnect':
        return {
          chips: (
            <Chip size="sm" variant="soft" color="warning" data-testid="connector-status-chip">
              Needs reconnect
            </Chip>
          ),
          actions: (
            <>
              {connectButton('Reconnect')}
              {menu(false)}
            </>
          ),
        };
      case 'workspace-not-installed':
        return { chips: unavailable, actions: connectButton('Try again', 'outlined') };
      case 'not-set-up':
        return { chips: unavailable };
      case 'signed-out':
        return {
          actions: (
            <Button
              size="sm"
              variant="outlined"
              color="neutral"
              onClick={() => void window.b4m.auth.signIn()}
              data-testid="connector-signin-btn"
            >
              Sign in
            </Button>
          ),
        };
      default:
        if (state.error === 'check-failed') {
          return { actions: connectButton('Try again', 'solid', () => void bridge.refresh()) };
        }
        return { actions: connectButton(state.error && state.error !== 'cancelled' ? 'Try again' : 'Connect') };
    }
  })();

  const hasNotice = state.error !== null || status === 'workspace-not-installed';
  const hasBelow = hasNotice || status === 'not-set-up' || (status === 'connected' && open);

  return (
    <div
      ref={row}
      onFocusCapture={() => (hadFocus.current = true)}
      onBlurCapture={event => {
        if (event.relatedTarget) hadFocus.current = event.currentTarget.contains(event.relatedTarget);
      }}
    >
      <ConnectorRow id="slack" name="Slack" icon={<SlackLogo />} {...slackLine(state)} {...parts}>
        {hasBelow && (
          <Stack spacing={1.25}>
            {hasNotice && <SlackNotice state={state} />}
            {status === 'not-set-up' && (
              <Typography level="body-xs" textColor="text.tertiary">
                A server admin can add one in Admin &gt; Slack. Or add your own Slack MCP server under{' '}
                <McpLink onOpenMcp={onOpenMcp} />.
              </Typography>
            )}
            {status === 'connected' && open && (
              <Stack spacing={1} data-testid="connector-details">
                {tools.length > 0 && (
                  <Box>
                    <Typography level="body-xs" sx={{ fontWeight: 'lg', mb: 0.5 }}>
                      Tools
                    </Typography>
                    <Stack direction="row" sx={{ flexWrap: 'wrap', gap: 0.5 }}>
                      {tools.map(tool => (
                        <Chip key={tool} size="sm" variant="soft" color="primary" data-testid="connector-tool-chip">
                          {tool}
                        </Chip>
                      ))}
                    </Stack>
                  </Box>
                )}
                {state.connectedAt && (
                  <Typography level="body-xs" textColor="text.tertiary">
                    Connected {connectedOn(state.connectedAt)}.
                  </Typography>
                )}
              </Stack>
            )}
          </Stack>
        )}
      </ConnectorRow>
    </div>
  );
}

/** Customize > Connectors: the services Bike4Mind links to for the user, one row each. */
export function ConnectorsSettings({ onOpenMcp }: { onOpenMcp: () => void }) {
  const { slack } = useConnectors();
  const [announcement, setAnnouncement] = useState('');
  return (
    <Stack spacing={1.25} data-testid="connectors-settings">
      <SlackRow state={slack} onAnnounce={setAnnouncement} onOpenMcp={onOpenMcp} />
      <Typography level="body-xs" textColor="text.tertiary">
        Need something that is not listed? Add an MCP server under <McpLink onOpenMcp={onOpenMcp} />.
      </Typography>
      <Box role="status" aria-live="polite" sx={VISUALLY_HIDDEN} data-testid="connectors-live">
        {announcement}
      </Box>
    </Stack>
  );
}
