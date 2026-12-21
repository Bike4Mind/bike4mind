import { useState } from 'react';
import Button from '@mui/joy/Button';
import Stack from '@mui/joy/Stack';
import Typography from '@mui/joy/Typography';

type State = { kind: 'idle' } | { kind: 'saving' } | { kind: 'allowed' } | { kind: 'failed'; reason: string };

/** A host with a punycode label: an internationalized name, shown only in its ASCII form. */
function isPunycode(host: string): boolean {
  return host.split('.').some(label => label.startsWith('xn--'));
}

function reasonOf(error: unknown): string {
  const message = error instanceof Error ? error.message : '';
  // Electron prefixes a rejected invoke with the channel and the error's name; the reason is what follows.
  const reason = message.replace(/^Error invoking remote method '[^']*': (\w*Error: )?/, '').trim();
  return reason || 'The host could not be allowed.';
}

function RefusedHostButton({ sessionId, callId, host }: { sessionId: string; callId: string; host: string }) {
  const [state, setState] = useState<State>({ kind: 'idle' });
  const allow = () => {
    setState({ kind: 'saving' });
    window.b4m.chat.allowRefusedHost(sessionId, callId, host).then(
      () => setState({ kind: 'allowed' }),
      (error: unknown) => setState({ kind: 'failed', reason: reasonOf(error) })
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
          Allow
          <Typography component="span" fontFamily="code" fontSize="inherit" sx={{ mx: 0.5 }}>
            {host}
          </Typography>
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
 * The row's "Allow <host> for this project" actions (sandbox network design 4.3): one per host the proxy refused
 * during the call. Main checks the host against the stored call before adding it, so this offers nothing it can widen.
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
  if (hosts.length === 0) return null;
  return (
    <Stack spacing={0.5} sx={{ mt: 0.5 }} data-testid="chat-refused-hosts">
      <Typography level="body-xs" textColor="text.secondary">
        The sandbox refused {hosts.length === 1 ? 'a host' : 'these hosts'} this command tried to reach.
      </Typography>
      {hosts.map(host => (
        <RefusedHostButton key={host} sessionId={sessionId} callId={callId} host={host} />
      ))}
    </Stack>
  );
}
