import type { ApprovalPrompt } from '../tools/types';
import type { ApprovalReasonCode, CodedReason } from './approvalReasons';

/**
 * What Approve for me ("auto") asks about: a short critical list, and everything else runs.
 *
 * The critical list is the hard floor (hardFloor.ts: protected settings and hooks, deletes outside
 * the project, force-push and branch deletes, credentials leaving the computer, publishing and other
 * irreversible steps, and the commands refused outright), the user's own ask rules, a tool that only
 * the app may answer, and a call the approval judge rates high risk. Every other reason code below
 * names something the scan could not prove safe, which is not by itself a reason to ask: the call
 * runs, and the judge (when on) is only asked to spot the clearly dangerous.
 *
 * One table covers every reason code, so a new code cannot be added without choosing a side
 * (`Record` over the code list), and a test keeps it in step with the hard floor.
 *
 * Must stay in sync with: hardFloor.ts (`isFloorCode` implies critical), approvalReasons.ts (the
 * code list) and ChatService.awaitApproval (the auto decision that reads `autoHoldsAsCritical`).
 */
export type Criticality = 'critical' | 'non-critical';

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
  'ask-rule': 'critical', // the user's own rule: it asks in every mode
  loop: 'non-critical',
  'outside-folders': 'non-critical',
  'ask-mode': 'non-critical', // Ask mode's own reason; never raised in auto
  irreversible: 'critical',
  'tool-asks-in-auto': 'non-critical',
  'tool-asks-in-full': 'critical', // a tool only the app may answer, such as a signed-in site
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
  refused: 'critical',
  'system-change': 'critical',
  interactive: 'critical',
  unknown: 'non-critical',
};

export const isCriticalCode = (code: ApprovalReasonCode): boolean => CRITICALITY[code] === 'critical';

/**
 * Whether Approve for me must ask about this prompt whatever the judge says: one of the codes that
 * stops auto is critical, or the tool asks in every mode and names no reason (a tool only the app
 * may answer). The hard floor and the user's ask rules are decided before this is consulted.
 */
export function autoHoldsAsCritical(
  prompt: Pick<ApprovalPrompt, 'askInFull' | 'reasons' | 'reasonCodes' | 'stopCodes'>
): boolean {
  const codes = prompt.reasonCodes ?? [];
  const stopping = prompt.stopCodes?.auto;
  if (codes.some(code => isCriticalCode(code) && (!stopping || stopping.includes(code)))) return true;
  return prompt.askInFull === true && codes.length === 0;
}

/**
 * Shell commands that change system settings or the keychain. Defence in depth over command text,
 * like the hard floor's refusals, and only Approve for me consults it: the other modes are
 * unchanged. `sudo` and the like are refused outright (hardFloor.ts) before this is reached.
 */
const SYSTEM_CHANGE: readonly RegExp[] = [
  /\bsecurity\s+(add-|delete-|import\b|export\b|set-|create-keychain|authorizationdb|unlock-keychain|lock-keychain)/i,
  /\bdefaults\s+(write|delete|import)\s+(-g\b|-globalDomain\b|NSGlobalDomain\b|com\.apple\.)/i,
  /\blaunchctl\s+(load|unload|bootstrap|bootout|enable|disable|kickstart|submit|remove)\b/i,
  /\b(scutil\s+--set|networksetup\s+-|systemsetup\s+-|pmset\b|csrutil\b|spctl\s+--|dscl\b|sysadminctl\b|nvram\b|tccutil\b|profiles\s+(install|remove)|diskutil\s+(erase|partition|apfs\s+delete|secureErase))/i,
];

const SYSTEM_CHANGE_REASON = 'Changes system settings or the keychain.';

/** The Approve for me stop for a shell command that changes system settings or the keychain, or none. */
export function systemChangeStops(shellCommand: string | undefined): CodedReason[] {
  if (shellCommand === undefined) return [];
  return SYSTEM_CHANGE.some(pattern => pattern.test(shellCommand)) ? [['system-change', SYSTEM_CHANGE_REASON]] : [];
}
