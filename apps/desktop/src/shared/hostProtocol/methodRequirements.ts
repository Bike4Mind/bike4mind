import type { HostMethod } from './methods';
import type { HostCapability } from './version';

type MethodRequirement = { capability: HostCapability; sinceMinor: number };

/**
 * What a host must offer before a client calls each method that is not in every host: the
 * capability it advertises and the lowest protocol minor both sides agreed on. A client checks
 * both with hostServesMethod rather than trying the call.
 */
export const hostMethodRequirements = {
  'attachment/uploadBegin': { capability: 'attachments', sinceMinor: 4 },
  'attachment/uploadChunk': { capability: 'attachments', sinceMinor: 4 },
  'attachment/uploadCommit': { capability: 'attachments', sinceMinor: 4 },
  'attachment/uploadBeginTruncated': { capability: 'attachments', sinceMinor: 5 },
  'attachment/uploadAbort': { capability: 'attachments', sinceMinor: 4 },
  'attachment/read': { capability: 'attachments', sinceMinor: 4 },
  'attachment/discard': { capability: 'attachments', sinceMinor: 4 },
  'attachment/copyDraft': { capability: 'attachments', sinceMinor: 4 },
  'attachment/discardDraft': { capability: 'attachments', sinceMinor: 4 },
  'attachment/fromMedia': { capability: 'attachments', sinceMinor: 4 },
  'attachment/fromPath': { capability: 'attachments', sinceMinor: 4 },
  'session/configure': { capability: 'sessionSettings', sinceMinor: 4 },
  'turn/continue': { capability: 'turnRevision', sinceMinor: 4 },
  'turn/edit': { capability: 'turnRevision', sinceMinor: 4 },
  'turn/regenerate': { capability: 'turnRevision', sinceMinor: 4 },
  'session/clearContext': { capability: 'sessionActions', sinceMinor: 6 },
  'session/compact': { capability: 'sessionActions', sinceMinor: 6 },
  'session/setPinned': { capability: 'sessionActions', sinceMinor: 6 },
  'task/action': { capability: 'sessionActions', sinceMinor: 6 },
  'history/state': { capability: 'history', sinceMinor: 6 },
  'history/setForSession': { capability: 'history', sinceMinor: 6 },
  'history/search': { capability: 'history', sinceMinor: 6 },
  'history/clear': { capability: 'history', sinceMinor: 6 },
  'history/searchMessages': { capability: 'history', sinceMinor: 7 },
  'history/messageSearch': { capability: 'history', sinceMinor: 7 },
  'history/setMessageSearch': { capability: 'history', sinceMinor: 7 },
  'background/list': { capability: 'backgroundControl', sinceMinor: 6 },
  'background/read': { capability: 'backgroundControl', sinceMinor: 6 },
  'background/moveToBackground': { capability: 'backgroundControl', sinceMinor: 6 },
  'loop/command': { capability: 'loops', sinceMinor: 6 },
  'loop/get': { capability: 'loops', sinceMinor: 6 },
  'client/focus': { capability: 'clientRequests', sinceMinor: 6 },
  'session/turnCursor': { capability: 'turnCursor', sinceMinor: 6 },
  'usage/local': { capability: 'localUsage', sinceMinor: 6 },
  'skills/list': { capability: 'skills', sinceMinor: 6 },
  'skills/setProjectTrusted': { capability: 'skills', sinceMinor: 6 },
  'fs/createDirectory': { capability: 'folderCreate', sinceMinor: 6 },
} as const satisfies Partial<Record<HostMethod, MethodRequirement>>;

export type GatedHostMethod = keyof typeof hostMethodRequirements;

/** Whether a host with these capabilities, at the agreed minor, serves `method`. */
export function hostServesMethod(
  method: GatedHostMethod,
  host: { capabilities: readonly string[]; agreedMinor: number }
): boolean {
  const { capability, sinceMinor } = hostMethodRequirements[method];
  return host.agreedMinor >= sinceMinor && host.capabilities.includes(capability);
}
