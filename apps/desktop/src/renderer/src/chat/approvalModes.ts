import type { ApprovalReasonCode } from '@shared/approvalReasons';
import type { ChatApprovalMode, ChatToolCall } from '@shared/chat';

/**
 * How one approval mode reads in the popover and on the pill.
 *
 * `tone: 'warning'` is carried here rather than decided in the component so the one coloured
 * row is a property of the mode itself, testable without a DOM: exactly one option is the
 * outlier, and it is the one that removes the last thing standing between a crafted prompt and
 * the rest of the disk.
 */
export interface ApprovalModeOption {
  mode: ChatApprovalMode;
  label: string;
  description: string;
  tone: 'neutral' | 'warning';
}

/**
 * The three options, in the order they are offered: safest first.
 *
 * The wording of 'full' is deliberately blunt and is not softened anywhere in the UI. Commands
 * run as the user with nothing confining them, so a mode that stops asking really does mean
 * any file this user can read may be read and handed to the model. A description
 * that implied otherwise would be the most dangerous string in the app.
 */
export const APPROVAL_MODE_OPTIONS: readonly ApprovalModeOption[] = [
  {
    mode: 'ask',
    label: 'Ask for approval',
    description: 'Always ask before running a command or changing a file',
    tone: 'neutral',
  },
  {
    mode: 'auto',
    label: 'Approve for me',
    description:
      'Runs everything except the always-ask list, repeated calls, leaving the sandbox, a signed-in site (once per site) and what your ask rules name',
    tone: 'neutral',
  },
  {
    mode: 'full',
    label: 'Full access',
    description:
      'Runs commands and edits without asking, except deletes that cannot be undone and the other actions that always ask, such as changes to protected settings. Commands can read any file on this computer and reach the internet',
    tone: 'warning',
  },
];

/**
 * What "Approve for me" asks about every time: one phrase per hard-floor reason code (the codes of
 * `permissions/hardFloor.ts`, kept complete by ApprovalChoice.test.tsx).
 */
export const APPROVAL_ALWAYS_ASK: Readonly<Partial<Record<ApprovalReasonCode, string>>> = {
  'protected-location': 'a command that reaches a location Desktop protects',
  'settings-write-unfollowable': 'a command that may write permission or hook settings',
  'redirect-arguments': 'a command with arguments written after a redirect',
  'protected-unresolved': 'a write while Desktop cannot resolve a protected folder',
  'scan-unfinished': 'a command Desktop could not finish checking',
  irreversible: 'an action that cannot be undone, such as deleting a conversation',
  'delete-outside-folders': 'a delete outside your folders',
  'git-clean': 'a git clean',
  publish: 'publishing a package',
  'force-push': 'a force-push',
  'remote-delete': 'a branch or tag delete on the remote',
  'credential-outbound': 'sending credentials off this computer',
  'credential-write': 'writing a .env file',
  'environment-dump': 'printing the whole environment',
  'pr-merge': 'merging a pull request',
  'volume-delete': 'deleting container volumes',
  'api-unreadable': 'a GitHub API write that cannot be read',
  'wsl-distro-outside-project': 'a command that reaches a WSL distro this project has no folder in',
  'wsl-unnamed-distro': 'a WSL command that does not name its distro',
  'wsl-system-distro': 'a command in the WSL system distro',
  'wsl-management': 'a command that manages WSL itself',
};

/**
 * What the popover says about every mode at once.
 *
 * Kept as their own lines rather than folded into the rows because they hold whichever mode the
 * user picks, and hanging them off the orange row would read as reassurance attached to the one
 * option that has none to offer.
 *
 * The first two 'auto' lines are the ones that are not a limit, and they are here for the
 * opposite reason: 'auto' runs nearly everything, and the path check only sees paths written in
 * the command. Stating the gap where the reassurance is read is the only place stating it is any
 * use.
 */
export const APPROVAL_MODE_FOOTNOTES: readonly string[] = [
  'Commands run as you and are not confined to the folders you have shared; file edits are.',
  '"Approve for me" runs every other command and edit without asking, including builds, installs, downloads, programs Desktop cannot follow, and commands that write outside your folders, as you.',
  `"Approve for me" asks before ${Object.values(APPROVAL_ALWAYS_ASK).join('; ')}; the same call made three times in a row; a run outside the sandbox; the first open of a signed-in site in a chat; and anything your ask rules name.`,
  'A pull request merge or a force-push runs without asking, in every mode, when a rule you saved in the app names it. In "Approve for me" and "Full access", a merge also runs when your message says only to merge that pull request, alone or in a list of pull requests you name.',
  'Your own permission rules still apply in every mode: deny rules block and ask rules ask.',
  'Deleting a conversation always asks, in every mode, because it cannot be undone.',
  'File edits into this app\'s own data folder or your credential folders such as ~/.ssh are refused in every mode. A command that writes one asks in "Approve for me".',
  '"Full access" asks only before an action that cannot be undone, a command that writes, or names in a form Desktop cannot read, permission and hook settings, a command that reaches this app\'s data or a credential folder, and a command that reaches a WSL distro this project has no folder in.',
  'Full access lasts until you quit: a conversation left on it reopens on "Ask for approval".',
  'A session the agent starts on its own never runs at full access; it inherits at most "Approve for me".',
  'A new conversation starts in the mode you picked last, except "Full access", which is never carried over.',
];

export function approvalModeOption(mode: ChatApprovalMode): ApprovalModeOption {
  return APPROVAL_MODE_OPTIONS.find(option => option.mode === mode) ?? APPROVAL_MODE_OPTIONS[0];
}

/** What the pill reads when there is a conversation open. Short enough not to crowd the row. */
export function approvalModeLabel(mode: ChatApprovalMode): string {
  return approvalModeOption(mode).label;
}

export const CHAT_ALLOW_LABEL = 'Allow in this chat';

/** File tools whose "Allow in this chat" is filed on the target file (writeTools.ts `fileChangeAllowance`). */
const FILE_CHANGE_TOOLS: ReadonlySet<string> = new Set(['file_write', 'file_edit', 'apply_patch']);

export function chatApprovalScope(call: ChatToolCall): string | undefined {
  if (call.approvalWhy?.by !== 'floor') return call.approvalAlways;
  // The host sends `approvalAlways` for a file change only when the allowance is keyed on that one file (a delete,
  // a move and a multi-file patch send none), so it is the whole account of what a later change to it needs.
  if (FILE_CHANGE_TOOLS.has(call.name) && call.approvalAlways) return call.approvalAlways;
  const shell = call.name === 'bash_execute' || call.name === 'bash_background';
  return `only this exact ${shell ? 'command' : 'call'}`;
}

export function defaultsToChatApproval(call: ChatToolCall): boolean {
  return (
    !call.approvalIrreversible &&
    !call.approvalOnceOnly &&
    !(call.approvalDiffs ?? (call.approvalDiff ? [call.approvalDiff] : [])).length &&
    !call.name.startsWith('generate_')
  );
}
