import type { ApprovalReasonCode } from './approvalReasons';

/**
 * What Approve for me asks about: a short critical list, and everything else runs.
 *
 * Critical is exactly the hard floor (`FLOOR_CODES` in hardFloor.ts), plus a call the approval judge
 * rates high risk. Every other reason code names something the scan could not prove safe, which is
 * not by itself a reason to ask: the call runs, and the judge (when on) is only asked to spot the
 * clearly dangerous. `unchanged` marks the paths this change leaves alone: a command refused outright,
 * the user's own ask rule, and tools that ask by design.
 *
 * This table is documentation and a test target, not a second source of truth: the decision reads
 * the hard floor, and a test keeps the critical keys equal to `FLOOR_CODES`.
 */
export type Criticality = 'critical' | 'non-critical' | 'unchanged';

export const CRITICALITY: Readonly<Record<ApprovalReasonCode, Criticality>> = {
  // A shell command's own reasons.
  'script-unchecked': 'non-critical',
  'env-file-read': 'non-critical',
  outbound: 'non-critical',
  'recursive-delete': 'non-critical', // outside the project it is 'delete-outside-folders'
  'session-code': 'non-critical',
  'git-hooks-changed': 'non-critical',
  'git-program': 'non-critical',
  'git-path-unplaced': 'non-critical',
  'git-signing': 'non-critical',
  'remote-clone': 'non-critical',
  'protected-location': 'critical', // Desktop's own permission, hook and app settings
  unfollowable: 'non-critical',
  'git-unlisted': 'non-critical',
  'settings-write-unfollowable': 'critical',
  'protected-unresolved': 'critical',
  'wsl-distro-outside-project': 'critical',
  'wsl-unnamed-distro': 'critical',
  'wsl-system-distro': 'critical',
  'wsl-management': 'critical',
  unreadable: 'non-critical',
  'unreadable-wsl': 'non-critical',
  // A run outside the macOS sandbox the model asked for.
  'sandbox-escape': 'non-critical',
  // The gate's own reasons.
  'ask-rule': 'unchanged', // the user's own rule: it asks in every mode
  loop: 'non-critical',
  'outside-folders': 'non-critical',
  'ask-mode': 'non-critical', // Ask mode's own reason; never raised in auto
  irreversible: 'critical',
  'tool-asks-in-auto': 'non-critical',
  'tool-asks-in-full': 'non-critical', // a tool that asks in Full access, such as a signed-in site: judged
  'part-undecided': 'non-critical',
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
  // Effects that stop Approve for me today and that the judge weighs.
  'outbound-write': 'non-critical',
  'broad-cleanup': 'non-critical',
  'remote-package': 'non-critical',
  'discards-changes': 'non-critical',
  // An MCP tool the server does not mark read-only.
  'mcp-unmarked': 'non-critical',
  'mcp-changes': 'non-critical',
  'mcp-destructive': 'non-critical',
  // Refused outright (sudo, system settings), and tools that ask by design.
  refused: 'unchanged',
  interactive: 'unchanged',
  unknown: 'non-critical',
};
