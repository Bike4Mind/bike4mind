import { z } from 'zod';

/*
 * Compatibility contract. Within a major version a change is additive only: new methods, new
 * optional fields, new capabilities. A receiver ignores notification methods and object keys it
 * does not know, so the schemas of methods from before 1.4 are not strict. Anything else
 * (removing or retyping a field, changing what a method means) bumps the major, and hosts and
 * clients of different majors refuse to talk.
 *
 * Methods added since 1.4 have strict schemas, params and results alike: an unknown key is
 * refused. The host does not track the minor each connection agreed on, so one of these shapes
 * never grows within a major: a later minor that needs more adds a method (gated in
 * hostMethodRequirements) instead.
 */

export const hostProtocolVersionSchema = z.object({
  major: z.number().int().nonnegative(),
  minor: z.number().int().nonnegative(),
});
export type HostProtocolVersion = z.infer<typeof hostProtocolVersionSchema>;

export const HOST_PROTOCOL_VERSION = { major: 1, minor: 7 } as const satisfies HostProtocolVersion;

export type HostProtocolNegotiation =
  { ok: true; minor: number } | { ok: false; reason: 'client-too-old' | 'host-too-old' };

/** Majors must match; the agreed minor is the lower of the two, so neither side uses what the other lacks. */
export function negotiateHostProtocol(client: HostProtocolVersion, host: HostProtocolVersion): HostProtocolNegotiation {
  if (client.major < host.major) return { ok: false, reason: 'client-too-old' };
  if (client.major > host.major) return { ok: false, reason: 'host-too-old' };
  return { ok: true, minor: Math.min(client.minor, host.minor) };
}

/** Since 1.4 `attachments` also says the host serves the attachment/* methods. */
export const KNOWN_HOST_CAPABILITIES = [
  'queue',
  'backgroundProcesses',
  'attachments',
  'filePreview',
  'terminals',
  'localModels',
  'browserTools',
  // Since 1.6: loop/command and loop/get, and the session/loopChanged notification; gated by the
  // capability alone. No host advertised `loops` before they were served.
  'loops',
  'videoJobs',
  // Since 1.4: session/configure.
  'sessionSettings',
  // Since 1.4: turn/continue, turn/edit, turn/regenerate.
  'turnRevision',
  // Since 1.6: the host sends client/* requests to a client that lists clientCapabilities, and
  // serves client/focus.
  'clientRequests',
  // Since 1.6, gated by the capability alone (a 1.6 host without it never serves the method):
  // usage/local and session/turnCursor.
  'localUsage',
  'turnCursor',
  // The session/clearContext, session/compact, session/setPinned and task/action methods. A surface
  // is gated by this capability alone, so it adds no minor; the next one is the first cutover's.
  'sessionActions',
  // skills/list and skills/setProjectTrusted, gated by the capability alone like sessionActions.
  'skills',
  // fs/createDirectory, gated by the capability alone like sessionActions.
  'folderCreate',
  // history/state, history/setForSession, history/search and history/clear, and the history/changed
  // notification, gated by the capability alone; history/searchMessages, history/messageSearch and
  // history/setMessageSearch also need minor 7. Withdrawn by a host whose index could not open.
  'history',
  // background/list, background/read and background/moveToBackground, and the background/changed
  // notification; gated by the capability alone. Not `backgroundProcesses`: every host has
  // advertised that since 1.0 for background/stop alone, so it cannot say these are served.
  'backgroundControl',
] as const;
export type HostCapability = (typeof KNOWN_HOST_CAPABILITIES)[number];

/** On the wire capabilities are plain strings: a newer host may advertise names this client has never heard of. */
export const hostCapabilitiesSchema = z.array(z.string());

export function hasHostCapability(capabilities: readonly string[], capability: HostCapability): boolean {
  return capabilities.includes(capability);
}
