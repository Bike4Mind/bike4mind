import { useCallback, useEffect, useState } from 'react';
import Box from '@mui/joy/Box';
import Button from '@mui/joy/Button';
import Chip from '@mui/joy/Chip';
import ChipDelete from '@mui/joy/ChipDelete';
import Input from '@mui/joy/Input';
import Stack from '@mui/joy/Stack';
import Switch from '@mui/joy/Switch';
import Typography from '@mui/joy/Typography';
import type { SandboxNetworkListScope, SandboxNetworkSettings as Settings } from '@shared/chat';

/** Loaded from main, which owns the store; every change answers with what was saved. */
export function useSandboxNetwork() {
  const [settings, setSettings] = useState<Settings | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    void window.b4m.chat
      .getSandboxNetwork()
      .then(next => {
        if (live) setSettings(next);
      })
      .catch(err => {
        if (live) setError(`Could not load this setting. ${String(err)}`);
      });
    return () => {
      live = false;
    };
  }, []);
  /** Resolves true when it saved; a rejection's reason is kept for the caller to show. */
  const run = useCallback(async (change: () => Promise<Settings>): Promise<boolean> => {
    setError(null);
    try {
      setSettings(await change());
      return true;
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message.replace(/^Error invoking remote method '[^']*': (Error: )?/, '')
          : String(err)
      );
      return false;
    }
  }, []);
  return { settings, error, run };
}

function HostChips({
  hosts,
  onRemove,
  testId,
}: {
  hosts: string[];
  onRemove?: (host: string) => void;
  testId: string;
}) {
  return (
    <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 0.75 }} data-testid={testId}>
      {hosts.map(host => (
        <Chip
          key={host}
          size="sm"
          variant="soft"
          endDecorator={
            onRemove ? (
              <ChipDelete
                aria-label={`Remove ${host}`}
                data-testid={`sandbox-network-remove-${host}`}
                onDelete={() => onRemove(host)}
              />
            ) : undefined
          }
          data-testid={`sandbox-network-host-${host}`}
        >
          {host}
        </Chip>
      ))}
    </Box>
  );
}

function AddHost({
  scope,
  project,
  onAdd,
}: {
  scope: SandboxNetworkListScope;
  project?: string;
  onAdd: (host: string) => Promise<boolean>;
}) {
  const [value, setValue] = useState('');
  const submit = async () => {
    if (value.trim() === '') return;
    if (await onAdd(value)) setValue('');
  };
  return (
    <Stack direction="row" spacing={1}>
      <Input
        size="sm"
        placeholder="example.com or *.example.com"
        value={value}
        onChange={event => setValue(event.target.value)}
        onKeyDown={event => {
          if (event.key === 'Enter') void submit();
        }}
        slotProps={{ input: { 'aria-label': `Add a ${scope} host`, 'data-testid': `sandbox-network-${scope}-input` } }}
        sx={{ flex: 1 }}
      />
      <Button
        size="sm"
        variant="outlined"
        disabled={!project && scope === 'project'}
        onClick={() => void submit()}
        data-testid={`sandbox-network-${scope}-add`}
      >
        Add
      </Button>
    </Stack>
  );
}

export function SandboxNetworkControl() {
  const { settings, error, run } = useSandboxNetwork();
  const [project, setProject] = useState<string | null>(null);
  if (!settings) {
    return error ? (
      <Typography level="body-sm" color="danger" data-testid="sandbox-network-error">
        {error}
      </Typography>
    ) : null;
  }
  const chooseProject = async () => {
    const chosen = await window.b4m.chat.pickProjectDirectory();
    if (chosen) setProject(chosen);
  };
  const shown = settings.projects.find(entry => entry.project === project)?.hosts ?? [];
  return (
    <Stack spacing={2} data-testid="sandbox-network-section">
      <Stack direction="row" spacing={1.5} alignItems="center">
        <Switch
          checked={settings.enabled}
          onChange={event => void run(() => window.b4m.chat.setSandboxNetwork(event.target.checked))}
          slotProps={{ input: { 'aria-label': 'Sandbox network', 'data-testid': 'sandbox-network-switch' } }}
        />
        <Typography level="body-sm">
          {settings.enabled ? 'On' : 'Off'}
          {settings.explicit ? '' : ' (default for this build)'}
        </Typography>
      </Stack>
      <Stack spacing={0.75}>
        <Typography level="title-sm">Default hosts</Typography>
        <Typography level="body-xs" textColor="text.tertiary">
          Always allowed, and the host of each git remote of a project. Cannot be changed here.
        </Typography>
        <HostChips hosts={settings.defaults} testId="sandbox-network-defaults" />
      </Stack>
      <Stack spacing={0.75}>
        <Typography level="title-sm">Your hosts</Typography>
        <Typography level="body-xs" textColor="text.tertiary">
          Allowed in every project. An exact name or a *.suffix; internationalized names are stored as punycode.
        </Typography>
        <HostChips
          hosts={settings.user}
          testId="sandbox-network-user"
          onRemove={host => void run(() => window.b4m.chat.removeSandboxHost('user', host))}
        />
        <AddHost scope="user" onAdd={host => run(() => window.b4m.chat.addSandboxHost('user', host))} />
      </Stack>
      <Stack spacing={0.75}>
        <Typography level="title-sm">Project hosts</Typography>
        <Stack direction="row" spacing={1} alignItems="center">
          <Button
            size="sm"
            variant="outlined"
            onClick={() => void chooseProject()}
            data-testid="sandbox-network-project-pick"
          >
            {project ? 'Change project' : 'Choose project'}
          </Button>
          <Typography level="body-xs" textColor="text.tertiary" data-testid="sandbox-network-project-path" noWrap>
            {project ?? 'Pick a folder to see or add hosts for it.'}
          </Typography>
        </Stack>
        {project && (
          <>
            <HostChips
              hosts={shown}
              testId="sandbox-network-project"
              onRemove={host => void run(() => window.b4m.chat.removeSandboxHost('project', host, project))}
            />
            <AddHost
              scope="project"
              project={project}
              onAdd={host => run(() => window.b4m.chat.addSandboxHost('project', host, project))}
            />
          </>
        )}
        {settings.projects.length > 0 && (
          <Typography level="body-xs" textColor="text.tertiary" data-testid="sandbox-network-project-count">
            {settings.projects.length} project{settings.projects.length === 1 ? '' : 's'} with added hosts.
          </Typography>
        )}
      </Stack>
      {error && (
        <Typography level="body-sm" color="danger" data-testid="sandbox-network-error">
          {error}
        </Typography>
      )}
    </Stack>
  );
}
