import type { ApprovalReasonCode } from './approvalReasons';

/**
 * What Approve for me does for each approval reason code. Full access follows the
 * same table except for four `asks` codes that run there: `sandbox-escape`, `signed-in-site`, `loop` (the
 * repeat-call guard) and `session-code-outside`, since Full access runs every call the floor, an ask rule and an irreversible step
 * leave alone (MODE_TABLE in decide.ts):
 * - `critical`: the hard floor (`FLOOR_CODES` in hardFloor.ts); asks every time.
 * - `asks`: the user's ask rule, the repeat-call guard, a run outside the sandbox, a command that may write and is not
 *   fully read with no profile containing it (`unread-write`, asked in every mode), a call outside the full sandbox
 *   that runs code this session set up (`session-code-outside`), and tools whose card is the interaction itself.
 * - `refuses`: a command refused outright.
 * - `runs`: every other code; the call runs immediately.
 *
 * This table is documentation and a test target, not a second source of truth: the decision reads
 * the hard floor, and a test keeps the critical keys equal to `FLOOR_CODES`.
 */
export type Criticality = 'critical' | 'asks' | 'refuses' | 'runs';

export const CRITICALITY: Readonly<Record<ApprovalReasonCode, Criticality>> = {
  // A shell command's own reasons.
  'script-unchecked': 'runs',
  'env-file-read': 'runs',
  outbound: 'runs',
  'recursive-delete': 'runs', // outside the project it is 'delete-outside-folders'
  'session-code': 'runs',
  'git-hooks-changed': 'runs',
  'session-code-outside': 'asks', // a call outside the full sandbox runs code this session set up
  'session-code-unchecked': 'asks', // incomplete scan of the script's contents
  'session-code-sensitive': 'asks', // the script's contents raise a separate concern
  'git-program': 'runs',
  'git-path-unplaced': 'runs',
  'git-signing': 'runs',
  'remote-clone': 'runs',
  'protected-location': 'critical', // Desktop's own permission, hook and app settings
  unfollowable: 'runs',
  'unread-write': 'asks', // not contained by a sandbox profile; a saved rule or chat allowance settles it
  'git-unlisted': 'runs',
  'settings-write-unfollowable': 'critical',
  'redirect-arguments': 'critical',
  'protected-unresolved': 'critical',
  'scan-unfinished': 'critical',
  'wsl-distro-outside-project': 'critical',
  'wsl-unnamed-distro': 'critical',
  'wsl-system-distro': 'critical',
  'wsl-management': 'critical',
  unreadable: 'runs',
  'unreadable-wsl': 'runs',
  // A run outside the sandbox the model asked for.
  'sandbox-escape': 'asks',
  // Acting as the user on a signed-in site: the card appears once per site per chat.
  'signed-in-site': 'asks',
  // The gate's own reasons.
  'ask-rule': 'asks', // the user's own rule: it asks in every mode
  loop: 'asks', // the repeat-call guard
  'outside-folders': 'runs',
  'ask-mode': 'runs', // Ask mode's own reason; never raised in auto
  irreversible: 'critical',
  'tool-asks-in-auto': 'runs',
  'tool-asks-in-full': 'runs', // a tool that asks in Full access, such as a signed-in site: runs
  'part-undecided': 'runs',
  // Hard-floor items a shell command reports.
  'delete-outside-folders': 'critical',
  'git-clean': 'critical',
  publish: 'critical',
  'force-push': 'critical',
  'remote-delete': 'critical',
  'credential-outbound': 'critical',
  'credential-write': 'critical',
  'environment-dump': 'critical',
  'pr-merge': 'critical',
  'volume-delete': 'critical',
  'api-unreadable': 'critical',
  // Effects a shell command reports; they run.
  'outbound-write': 'runs',
  'broad-cleanup': 'runs',
  'remote-package': 'runs',
  'discards-changes': 'runs',
  // An MCP tool the server does not mark read-only.
  'mcp-unmarked': 'runs',
  'mcp-changes': 'runs',
  'mcp-destructive': 'runs',
  // Refused outright (sudo, system settings), and tools that ask by design.
  refused: 'refuses',
  interactive: 'asks',
  unknown: 'runs',
};
