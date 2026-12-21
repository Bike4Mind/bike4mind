import { useState } from 'react';
import Button from '@mui/joy/Button';
import Stack from '@mui/joy/Stack';
import Typography from '@mui/joy/Typography';
import { LOCAL_HOST_ID } from '@shared/hostBridge';
import { useSessionHost } from '../host/sessionHost';
import { ipcErrorDetail } from './ipcErrorDetail';

/** Buttons drawn under one row, so a command that tried hundreds of hosts stays one row. */
export const MAX_SHOWN_REFUSED_HOSTS = 10;

type State = { kind: 'idle' } | { kind: 'saving' } | { kind: 'allowed' } | { kind: 'failed'; reason: string };

/** A host with a punycode label: an internationalized name, shown only in its ASCII form. */
function isPunycode(host: string): boolean {
  return host.split('.').some(label => label.startsWith('xn--'));
}

function RefusedHostButton({ sessionId, callId, host }: { sessionId: string; callId: string; host: string }) {
  const [state, setState] = useState<State>({ kind: 'idle' });
  const allow = () => {
    setState({ kind: 'saving' });
    window.b4m.chat.allowRefusedHost(sessionId, callId, host).then(
      () => setState({ kind: 'allowed' }),
      (error: unknown) =>
        setState({ kind: 'failed', reason: ipcErrorDetail(error).trim() || 'The host could not be allowed.' })
    );
  };
  return (
    <Stack spacing={0.25} alignItems="flex-start" data-testid="chat-refused-host" data-host={host}>
      {state.kind === 'allowed' ? (
        <Typography level="body-xs" color="success" data-testid="chat-refused-host-allowed">
          {host} is allowed for this project.
        </Typography>
      ) : (
        <Button
          size="sm"
          variant="outlined"
          color="neutral"
          loading={state.kind === 'saving'}
          onClick={allow}
          data-testid="chat-refused-host-allow-btn"
        >
          {/* The exact host the proxy refused, in ASCII: a look-alike Unicode name cannot pass for another. */}
          Allow{' '}
          <Typography component="span" fontFamily="code" fontSize="inherit" sx={{ mx: 0.5 }}>
            {host}
          </Typography>{' '}
          for this project
        </Button>
      )}
      {isPunycode(host) && state.kind !== 'allowed' && (
        <Typography level="body-xs" textColor="text.tertiary" data-testid="chat-refused-host-punycode">
          An internationalized name, shown in punycode.
        </Typography>
      )}
      {state.kind === 'failed' && (
        <Typography level="body-xs" color="danger" data-testid="chat-refused-host-error">
          {state.reason}
        </Typography>
      )}
    </Stack>
  );
}

/**
 * The row's "Allow <host> for this project" actions (sandbox network design 4.3): one per host the proxy refused on
 * an HTTPS tunnel for not being on the list. Main checks the host against the stored call before adding it, so this
 * offers nothing it can widen.
 */
export function RefusedHostActions({
  sessionId,
  callId,
  hosts,
}: {
  sessionId: string;
  callId: string;
  hosts: string[];
}) {
  // The handler reads this machine's chats and list; a chat on a connected host keeps both on that host.
  const local = useSessionHost(sessionId) === LOCAL_HOST_ID;
  if (!local || hosts.length === 0) return null;
  const shown = hosts.slice(0, MAX_SHOWN_REFUSED_HOSTS);
  const more = hosts.length > shown.length;
  return (
    <Stack spacing={0.5} sx={{ mt: 0.5 }} data-testid="chat-refused-hosts">
      <Typography level="body-xs" textColor="text.secondary" data-testid="chat-refused-hosts-intro">
        {hosts.length === 1
          ? 'The sandbox refused a host this command tried to reach.'
          : 'The sandbox refused these hosts this command tried to reach.'}
      </Typography>
      {shown.map(host => (
        <RefusedHostButton key={host} sessionId={sessionId} callId={callId} host={host} />
      ))}
      {/* No count: main keeps at most MAX_REFUSED_HOSTS, so the number past the cut is not known here. */}
      {more && (
        <Typography level="body-xs" textColor="text.tertiary" data-testid="chat-refused-hosts-more">
          Not every refused host is shown here. Add the rest in Settings, Permissions, Sandbox network.
        </Typography>
      )}
    </Stack>
  );
}
