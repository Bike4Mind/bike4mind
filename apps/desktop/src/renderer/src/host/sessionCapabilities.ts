import { useMemo, useSyncExternalStore } from 'react';
import { LOCAL_HOST_ID } from '@shared/hostBridge';
import type { HostEntry } from '@shared/hostConnection';
import { hasHostCapability, hostServesMethod } from '@shared/hostProtocol';
import { hostAgreedMinor, hostCapabilities, hostRegistry, type HostRegistry } from './hostRegistry';
import { useSessionHost } from './sessionHost';

/**
 * Which session controls can work for a session, by the path their calls take. The one place that
 * decides what renders for a session on another host: a control checks its flag here, never the
 * host itself. Reading, sending, stopping, approving, renaming, archiving and deleting go over the
 * host protocol and are always available, so they have no flag.
 */
export type SessionCapabilities = {
  /**
   * Calls Desktop's own main process serves over IPC (`window.b4m.chat.*`): side chats, slash commands,
   * pinning, export, held relays, spawn suggestions, workspace changes
   * and prompt suggestions. They act on the local machine, so they serve local sessions only.
   */
  desktopChat: boolean;
  /** The terminal pane (`window.b4m.terminal`). */
  terminal: boolean;
  /** The browser pane and artifact or link opening in it (`window.b4m.browser`). */
  browser: boolean;
  /** The model picker and local model engine (`window.b4m.models`). */
  models: boolean;
  /** Loops: `/loop`, the loop pill and its stop button (`loop/command|get`), from a host that advertises `loops`. */
  loops: boolean;
  /** The queued-message list and its actions (`queue/*`), offered by a host that advertises `queue`. */
  queue: boolean;
  /** Attaching, reading and discarding files (`attachment/*`), from a 1.4 host with `attachments`. */
  attachments: boolean;
  /** Model, effort, cache TTL, generation and approval mode (`session/configure`), from a 1.4 host with `sessionSettings`. */
  sessionSettings: boolean;
  /** Continue, edit and regenerate (`turn/continue|edit|regenerate`), from a 1.4 host with `turnRevision`. */
  turnRevision: boolean;
  /**
   * Clear and compact the context, pin, and decide a worker's task (`session/clearContext|compact|setPinned`,
   * `task/action`), from a host that advertises `sessionActions`.
   */
  sessionActions: boolean;
  /**
   * The `/` skill picker listing the session's own host's skills (`skills/list`). A local session
   * reads them over IPC; a remote one from a host that advertises `skills`.
   */
  skills: boolean;
  /**
   * The Background tasks list, its output and Move to background (`background/list|read|moveToBackground`),
   * from a host that advertises `backgroundControl`.
   */
  background: boolean;
};

const LOCAL_CAPABILITIES: SessionCapabilities = {
  desktopChat: true,
  terminal: true,
  browser: true,
  models: true,
  loops: true,
  queue: true,
  attachments: true,
  sessionSettings: true,
  turnRevision: true,
  sessionActions: true,
  skills: true,
  background: true,
};

/**
 * What a session on `session.hostId` (absent: the local host) can offer. The local host offers
 * everything, as it always has. A remote host offers what has a host-protocol path in this client
 * AND that host advertised in `host/info`; the IPC-only controls stay off until the protocol
 * carries them, at which point their flag reads the host's capability list here.
 */
export function sessionCapabilities(
  session: { hostId?: string } | null | undefined,
  hosts: readonly HostEntry[]
): SessionCapabilities {
  const hostId = session?.hostId ?? LOCAL_HOST_ID;
  return capabilitiesOn(hostId, hostCapabilities(hostId, hosts), hostAgreedMinor(hostId, hosts) ?? 0);
}

function capabilitiesOn(hostId: string, advertised: readonly string[], agreedMinor: number): SessionCapabilities {
  if (hostId === LOCAL_HOST_ID) return LOCAL_CAPABILITIES;
  const host = { capabilities: advertised, agreedMinor };
  return {
    desktopChat: false,
    terminal: false,
    browser: false,
    models: false,
    loops: hostServesMethod('loop/command', host),
    queue: hasHostCapability(advertised, 'queue'),
    attachments: hostServesMethod('attachment/uploadBegin', host),
    sessionSettings: hostServesMethod('session/configure', host),
    turnRevision: hostServesMethod('turn/regenerate', host),
    skills: hostServesMethod('skills/list', host),
    sessionActions: hostServesMethod('session/clearContext', host),
    background: hostServesMethod('background/list', host),
  };
}

/**
 * sessionCapabilities for a session on `hostId`, kept current with the registry. It re-renders
 * only when that host's capability list changes, not on every state push (latency, say), so a
 * sidebar row can call it.
 */
export function useHostSessionCapabilities(hostId: string, registry: HostRegistry = hostRegistry): SessionCapabilities {
  // A string snapshot compares by value, which is what keeps the re-renders to real changes. Its
  // first line is the agreed minor, the rest the capabilities.
  const snapshot = () => {
    const entries = registry.entries();
    return [hostAgreedMinor(hostId, entries) ?? 0, ...hostCapabilities(hostId, entries)].join('\n');
  };
  const key = useSyncExternalStore(registry.subscribe, snapshot, snapshot);
  return useMemo(() => {
    const [minor, ...advertised] = key.split('\n');
    return capabilitiesOn(hostId, advertised, Number(minor));
  }, [hostId, key]);
}

/**
 * useHostSessionCapabilities for a session known by id (a listed session or a draft); with none, the
 * local host's. Follows the session directory, so the gate moves once a session's host is learned.
 */
export function useSessionCapabilities(sessionId: string | null | undefined): SessionCapabilities {
  return useHostSessionCapabilities(useSessionHost(sessionId));
}
