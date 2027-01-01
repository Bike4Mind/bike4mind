/**
 * Stable codes for why an approval card was shown, logged beside the free-text sentences so the
 * approval log can be counted without parsing prose. Each code is built next to the sentence it
 * stands for (shellTools.ts for the tool's own reasons, ChatService.awaitApproval for the gate's),
 * so the two cannot drift. Codes are only ever added: old log lines must keep their meaning.
 */
export const APPROVAL_REASON_CODES = [
  // A shell command's own reasons (shellTools.ts).
  'script-unchecked',
  'env-file-read',
  'outbound',
  'recursive-delete',
  'session-code',
  'git-hooks-changed',
  'session-code-outside',
  // A session-written script the call runs outside the full sandbox whose contents the scan could not clear.
  'session-code-unchecked',
  'session-code-sensitive',
  'git-program',
  'git-path-unplaced',
  'git-signing',
  'remote-clone',
  'protected-location',
  'unfollowable',
  'unread-write',
  'git-unlisted',
  'settings-write-unfollowable',
  'redirect-arguments',
  'protected-unresolved',
  'scan-unfinished',
  'wsl-distro-outside-project',
  'wsl-unnamed-distro',
  'wsl-system-distro',
  'wsl-management',
  'unreadable',
  'unreadable-wsl',
  // A run outside the sandbox the model asked for (sandboxRouting.ts).
  'sandbox-escape',
  // Opening, reading or acting on a site the user is signed in to with imported cookies (browserTools.ts).
  'signed-in-site',
  // The gate's own reasons (ChatService.awaitApproval).
  'ask-rule',
  'loop',
  'outside-folders',
  'ask-mode',
  'irreversible',
  'tool-asks-in-auto',
  'tool-asks-in-full',
  'part-undecided',
  // Hard-floor items a shell command reports (permissions/hardFloor.ts).
  'delete-outside-folders',
  'git-clean',
  'publish',
  'force-push',
  'remote-delete',
  'credential-outbound',
  'credential-write',
  'environment-dump',
  'pr-merge',
  'volume-delete',
  'api-unreadable',
  // Effects a shell command reports that stop Approve for me but not Full access
  // (permissions/shellEffects.ts).
  'outbound-write',
  'broad-cleanup',
  'remote-package',
  'discards-changes',
  // An MCP tool the server does not mark read-only (permissions/mcpApproval.ts).
  'mcp-unmarked',
  'mcp-changes',
  'mcp-destructive',
  // A command the hard floor refuses outright, before any card.
  'refused',
  // A tool that asks by design: a folder request, an MCP server config, a question to the user.
  'interactive',
  // A card was shown but no cause was recorded; logged rather than omitted so gaps are countable.
  'unknown',
] as const;

export type ApprovalReasonCode = (typeof APPROVAL_REASON_CODES)[number];

/** A reason sentence and the code it is counted under. */
export type CodedReason = readonly [code: ApprovalReasonCode, sentence: string];
