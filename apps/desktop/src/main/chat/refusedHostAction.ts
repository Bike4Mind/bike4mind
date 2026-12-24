import type { ChatSession, SandboxNetworkSettings } from '@shared/chat';
import type { SandboxNetworkStore } from './SandboxNetworkStore';
import { validateHostInput } from './tools/sandboxHosts';

/** Hosts kept on one stored call; a command that tried more still offers these, and the rest go through Settings. */
export const MAX_REFUSED_HOSTS = 50;

/**
 * The hosts a call's "Allow <host> for this project" action may offer (design 4.3): only those the proxy refused
 * on an HTTPS tunnel for not being on the list (`SandboxNetworkReport.unlistedHosts`), in ASCII (punycode for an
 * internationalized name), at most `MAX_REFUSED_HOSTS`. An address, a wildcard or anything the Settings list would
 * not take is left out, since adding it could only fail.
 */
export function refusedHostsOf(hosts: readonly string[] | undefined): string[] {
  const refused = new Set<string>();
  for (const host of hosts ?? []) {
    if (refused.size === MAX_REFUSED_HOSTS) break;
    const checked = validateHostInput(host);
    if (checked.ok && !checked.host.startsWith('*.')) refused.add(checked.host);
  }
  return [...refused];
}

/** The chat store, as the action reads it. */
export type RefusedHostSessions = { get: (id: string) => Promise<ChatSession | null> };

/** Whether any call with this id recorded the host as refused: a provider may reuse ids like `call_0` in one chat. */
function refusedOnCall(session: ChatSession, callId: string, host: string): boolean {
  return (session.messages ?? []).some(message =>
    (message.toolCalls ?? []).some(
      call => call.id === callId && Array.isArray(call.refusedHosts) && call.refusedHosts.includes(host)
    )
  );
}

/**
 * Adds a host the proxy refused to the project list of the chat that ran the call. Runs only in the main process,
 * from the chat's action: the host must be one the stored call recorded as refused, so neither the renderer nor
 * model output can name another one, and the project is the chat's own.
 */
export async function allowRefusedHost(
  sessions: RefusedHostSessions,
  store: Pick<SandboxNetworkStore, 'add'>,
  sessionId: unknown,
  callId: unknown,
  host: unknown
): Promise<SandboxNetworkSettings> {
  if (typeof sessionId !== 'string' || typeof callId !== 'string' || typeof host !== 'string') {
    throw new Error('Unknown refused host.');
  }
  const session = await sessions.get(sessionId);
  if (!session) throw new Error('That chat no longer exists.');
  const project = session.project?.directory;
  if (!project) throw new Error('This chat has no project to allow the host for.');
  if (!refusedOnCall(session, callId, host)) throw new Error('Only a host the sandbox refused can be allowed here.');
  return store.add('project', host, project);
}
