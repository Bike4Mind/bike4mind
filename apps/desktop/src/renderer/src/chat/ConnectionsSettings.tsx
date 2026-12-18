import { useEffect, useMemo, useState } from 'react';
import Alert from '@mui/joy/Alert';
import Button from '@mui/joy/Button';
import Chip from '@mui/joy/Chip';
import Sheet from '@mui/joy/Sheet';
import Stack from '@mui/joy/Stack';
import Typography from '@mui/joy/Typography';
import type { HostEntry, SshAliasDescription, SshAliasEntry } from '@shared/hostConnection';
import type { SshHostRoute } from '@shared/sshTarget';
import { useHostEntries } from '../host/hostRegistry';
import { accountLine, hostStatusView, localHostNeedsAttention, retryFailure } from '../host/hostPresentation';
import { OPERATION_LABEL, hostOperations, useHostOperation } from '../host/hostOperations';
import { useDesktopVersion } from '../host/useDesktopVersion';
import { useNow } from '../host/useNow';
import { useSshAliases, useSshHostRoutes } from '../host/useSshAliases';
import { AddHostForm } from './AddHostForm';
import { HostActions } from './HostActions';
import { HostErrorDetail, HostOperationNotice, HostStatusDot } from './HostStatus';

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const remoteHosts = (entries: readonly HostEntry[]): HostEntry[] => entries.filter(entry => entry.kind === 'remote');

export function connectionsSummary(entries: readonly HostEntry[]): string {
  const remote = remoteHosts(entries);
  if (remote.length === 0) return 'No remote hosts. Add one by name or from your SSH config.';
  const connected = remote.filter(entry => entry.state.status === 'connected').length;
  return `${remote.length} ${remote.length === 1 ? 'host' : 'hosts'}, ${connected} connected`;
}

/** One word for the nav row when a host needs the user; nothing when all is well. */
export function connectionsAttention(entries: readonly HostEntry[]): string | undefined {
  const remote = remoteHosts(entries);
  if (remote.some(entry => entry.state.status === 'needsSignIn')) return 'Sign in';
  if (remote.some(entry => entry.state.status === 'failed' || entry.state.status === 'accountMismatch'))
    return 'Failed';
  return undefined;
}

/**
 * What `ssh -G` resolves each alias to, fetched in one call on every alias re-read; absent while it
 * loads. Main caches each alias for a minute (aliasDescriber.ts), so an edited endpoint can lag that long.
 */
function useAliasDescriptions(aliases: readonly SshAliasEntry[] | null): ReadonlyMap<string, SshAliasDescription> {
  const [descriptions, setDescriptions] = useState<ReadonlyMap<string, SshAliasDescription>>(new Map());
  useEffect(() => {
    if (!aliases?.length) {
      setDescriptions(current => (current.size === 0 ? current : new Map()));
      return;
    }
    let live = true;
    window.b4m.host
      .describeSshAliases()
      .then(next => live && setDescriptions(new Map(next.map(description => [description.alias, description]))))
      .catch((failure: unknown) => console.warn('Could not resolve the SSH aliases', failure));
    return () => {
      live = false;
    };
  }, [aliases]);
  return descriptions;
}

function Endpoint({ description }: { description: SshAliasDescription | undefined }) {
  if (!description) return null;
  const port = description.port === 22 ? '' : `:${description.port}`;
  return (
    <Typography level="body-xs" textColor="text.tertiary" data-testid="connections-host-endpoint">
      {description.user}@{description.hostname}
      {port}
    </Typography>
  );
}

function HostRow({
  entry,
  route,
  description,
}: {
  entry: HostEntry;
  route: SshHostRoute | null;
  description: SshAliasDescription | undefined;
}) {
  const desktopVersion = useDesktopVersion();
  const operation = useHostOperation(entry.hostId);
  const now = useNow();
  const view = hostStatusView(entry.state, desktopVersion, now, entry.kind);
  const { state } = entry;
  const installing = operation.status === 'running';
  // One failure, one block: a running or failed host operation already says what went wrong.
  const retrying = operation.status === 'running' || operation.status === 'failed' ? null : retryFailure(entry.state);
  const statusLabel = installing ? OPERATION_LABEL[operation.kind].running : view.label;
  return (
    <Sheet
      variant="outlined"
      sx={{ borderRadius: 'sm', px: 1.5, py: 1.25 }}
      data-testid="connections-host"
      data-host-id={entry.hostId}
      data-status={state.status}
    >
      <Stack spacing={1}>
        <Stack direction="row" spacing={1} sx={{ alignItems: 'center' }}>
          <HostStatusDot tone={installing ? 'primary' : view.tone} label={statusLabel} testId="connections-host-dot" />
          <Stack sx={{ flex: 1, minWidth: 0 }}>
            <Typography level="title-sm" noWrap data-testid="connections-host-name">
              {entry.label}
            </Typography>
            <Endpoint description={description} />
          </Stack>
          <Chip
            size="sm"
            variant="soft"
            color={installing ? 'primary' : view.tone}
            data-testid="connections-host-status"
          >
            {statusLabel}
          </Chip>
        </Stack>
        {state.status === 'connected' && (
          <Typography level="body-xs" textColor="text.secondary" data-testid="connections-host-version">
            Host version {state.info.hostVersion}. {accountLine(state.info.account)}.
          </Typography>
        )}
        {view.detail && !installing && state.status !== 'failed' && (
          <Typography level="body-xs" textColor="text.secondary" data-testid="connections-host-detail">
            {view.detail}
          </Typography>
        )}
        {/* One failure, one red block: a local install failure already explains the failed state. */}
        {state.status === 'failed' && !(entry.kind === 'local' && operation.status === 'failed') && (
          <HostErrorDetail
            failure={state.failure}
            hostKind={entry.kind}
            route={route}
            testId="connections-host-failure"
          />
        )}
        {retrying && (
          <HostErrorDetail
            failure={retrying}
            hostKind={entry.kind}
            color="warning"
            // The failure may be another route's than the first, so no ssh command to reproduce it.
            route={null}
            testId="connections-host-retry-failure"
          />
        )}
        <HostOperationNotice
          operation={operation}
          hostKind={entry.kind}
          hostLabel={entry.label}
          route={route}
          testId="connections-host-operation"
          onDismiss={() => hostOperations.dismiss(entry.hostId)}
        />
        <HostActions entry={entry} testIdPrefix="connections-action" />
      </Stack>
    </Sheet>
  );
}

function AliasRow({ alias, description }: { alias: string; description: SshAliasDescription | undefined }) {
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const add = async () => {
    setAdding(true);
    setError(null);
    try {
      await window.b4m.host.addSshHost(alias);
    } catch (failure) {
      setError(message(failure));
    } finally {
      setAdding(false);
    }
  };
  return (
    <Sheet
      variant="outlined"
      sx={{ borderRadius: 'sm', px: 1.5, py: 1.25 }}
      data-testid="connections-alias"
      data-alias={alias}
    >
      <Stack direction="row" spacing={1} sx={{ alignItems: 'center' }}>
        <Stack sx={{ flex: 1, minWidth: 0 }}>
          <Typography level="title-sm" noWrap>
            {alias}
          </Typography>
          <Endpoint description={description} />
        </Stack>
        <Chip size="sm" variant="soft" color="neutral">
          In your SSH config
        </Chip>
        <Button size="sm" loading={adding} onClick={() => void add()} data-testid="connections-alias-add-btn">
          Add
        </Button>
      </Stack>
      {error && (
        <Alert color="danger" size="sm" sx={{ mt: 1 }} data-testid="connections-alias-error">
          {error}
        </Alert>
      )}
    </Sheet>
  );
}

/**
 * Remote machines: a field to add one by name, the hosts Desktop knows, then the aliases of
 * `~/.ssh/config` not added yet as suggestions. Connection state is main's, mirrored by the host
 * registry; this page only shows it and offers the actions each state allows.
 */
export function ConnectionsSettings() {
  const entries = useHostEntries();
  const { aliases, error } = useSshAliases(entries);
  const hosts = useMemo(() => remoteHosts(entries), [entries]);
  const local = entries.find(entry => entry.kind === 'local');
  const desktopVersion = useDesktopVersion();
  const localOperation = useHostOperation(local?.hostId ?? '');
  // This computer gets a row only while its daemon needs the user (see localHostNeedsAttention).
  const localShown =
    local !== undefined && localHostNeedsAttention(local, desktopVersion, localOperation.status === 'idle');
  const descriptions = useAliasDescriptions(aliases);
  const routes = useSshHostRoutes(entries);
  const unadded = (aliases ?? []).filter(entry => entry.hostId === null);
  // A typed host is named by what was typed, so only an alias has an endpoint line to add.
  const descriptionOf = (route: SshHostRoute | null): SshAliasDescription | undefined =>
    route?.source === 'sshConfigAlias' ? descriptions.get(route.alias) : undefined;

  // data-agent-no-drive: adding, connecting and installing a host run ssh and a remote shell as the
  // user with no card, so app_* tools refuse the page.
  return (
    <Stack spacing={1} data-testid="connections-settings" data-agent-no-drive="the remote host settings">
      <AddHostForm />
      {error && (
        <Alert color="danger" size="sm" data-testid="connections-aliases-error">
          {error}
        </Alert>
      )}
      {local && localShown && <HostRow entry={local} route={null} description={undefined} />}
      {hosts.map(entry => {
        const route = routes.get(entry.hostId) ?? null;
        return <HostRow key={entry.hostId} entry={entry} route={route} description={descriptionOf(route)} />;
      })}
      {unadded.length > 0 && (
        <Typography level="title-sm" textColor="text.secondary" sx={{ pt: 1 }} data-testid="connections-suggestions">
          From your SSH config
        </Typography>
      )}
      {unadded.map(entry => (
        <AliasRow key={entry.alias} alias={entry.alias} description={descriptions.get(entry.alias)} />
      ))}
      {hosts.length === 0 && unadded.length === 0 && aliases !== null && !localShown && (
        <Typography level="body-sm" textColor="text.secondary" data-testid="connections-empty">
          No machines yet. Type one above; hosts in your ~/.ssh/config are listed here too.
        </Typography>
      )}
    </Stack>
  );
}
