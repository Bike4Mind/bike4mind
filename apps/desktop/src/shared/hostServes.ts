import { LOCAL_HOST_ID } from './hostBridge';
import type { HostEntry } from './hostConnection';
import { hostServesMethod, type GatedHostMethod } from './hostProtocol';

/**
 * Whether `hostId` serves a gated method right now, by the host list main publishes. The local
 * host is this build's own, so it always does; a remote host must be connected, advertise the
 * capability and have agreed a minor that carries the method. Main's attachment uploader and the
 * renderer's gates both decide with this.
 */
export function hostEntryServes(hostId: string, method: GatedHostMethod, entries: readonly HostEntry[]): boolean {
  if (hostId === LOCAL_HOST_ID) return true;
  const entry = entries.find(candidate => candidate.hostId === hostId);
  if (entry?.state.status !== 'connected') return false;
  const { capabilities, protocol } = entry.state.info;
  return hostServesMethod(method, { capabilities, agreedMinor: protocol.minor });
}
