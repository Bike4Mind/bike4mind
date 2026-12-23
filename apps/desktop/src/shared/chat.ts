import type { RootPolicy, ModelSelection, WorkerTask } from './orchestration';
/**
 * The chat vocabulary that crosses the contextBridge.
 *
 * Sessions are stored on this machine, not on the server - the desktop client follows the
 * CLI's completion path (`POST /api/ai/v1/completions`), which is stateless: it takes a
 * message array and streams a reply, and knows nothing about sessions. A consequence worth
 * knowing before you look for them: desktop conversations do not appear in the web app.
 *
 * Credential-free like @shared/auth, for the same reason - see src/shared/ipc.ts.
 */

import type { GithubRef } from './githubRefs';
import type {
  GenerationJobState,
  OffPeakPricing,
  PlanProgress,
  PromptCacheTtl,
  ValidationViolation,
} from '@bike4mind/common';
import type { ReasoningEffortSetting } from '@bike4mind/local-models/model-settings';
import type { ChildOutcome } from './agentOutcome';
import type { ChatImportOrigin } from './claudeImport';
import type { CatalogSampling, GenerationSettings, ModelControls } from './generation';
import type { ApprovalReasonCode } from './approvalReasons';
import type { RememberedLaunch } from './permissions';
import type { ChatQuestionAnswer } from './questions';
import type { SkillSource } from './skills';
import type { LocalCopyReason } from './webLinkedChat';
import { parseLocalModelId } from '@bike4mind/local-models/model-settings';

export {
  localModelId,
  parseLocalModelId,
  REASONING_EFFORT_SETTINGS,
  type ReasoningEffortSetting,
} from '@bike4mind/local-models/model-settings';

export type ChatRole = 'user' | 'assistant';

/**
 * 'moved' is a settled state that is not an outcome: the command did not finish here, it was
 * handed to the background and is still going. Neither 'done' nor 'error' could say that
 * without claiming something that did not happen.
 */
export type ChatToolStatus = 'awaiting-approval' | 'running' | 'done' | 'error' | 'denied' | 'moved';

/**
 * One line of a proposed change, as the approval prompt renders it.
 *
 * Structured rather than a unified-diff string: the renderer shows line numbers and colours
 * each line by kind, and parsing "+"/"-" prefixes back out of text would misread any source
 * line that legitimately starts with one.
 */
export type ChatDiffLineKind = 'context' | 'add' | 'remove' | 'gap';

export interface ChatDiffLine {
  kind: ChatDiffLineKind;
  text: string;
  /** Line number before the change; absent on added lines and on gaps. */
  oldLine?: number;
  /** Line number after the change; absent on removed lines and on gaps. */
  newLine?: number;
}

/**
 * A line-by-line change to one file.
 *
 * It is carried in two places, and which one holds it is the whole contract:
 *  - `ChatToolCall.approvalDiff` is an INTENTION, computed BEFORE the user is asked. That is
 *    the point of the write gate: approving "write file" with no visible change is not
 *    informed consent. Nothing has touched the disk for as long as it is on screen.
 *  - `ChatToolCall.diff` is a RECORD, attached only after the write returned.
 *
 * One shape serves both because the write tools hold a per-file lock across the read and the
 * write and re-check the file against the snapshot they planned against, so the change they
 * planned is the change they applied. Neither field is ever set on the other's behalf.
 */
export interface ChatDiff {
  /** Absolute path the change applies to. */
  path: string;
  operation: 'create' | 'overwrite' | 'edit' | 'delete';
  /** Set when the file was renamed as well as changed: where it was before. */
  movedFrom?: string;
  added: number;
  removed: number;
  lines: ChatDiffLine[];
  /** Set when the change was too large to render exactly; `lines` is then a summary of it. */
  truncated?: boolean;
}

/**
 * A generated image or audio clip, ready for the renderer to load.
 *
 * `url` is always a `b4m-media://` URL served by the main process out of this app's own media
 * folder - never a data URL, and never the backend's URL. The bytes are fetched once in main
 * and written to disk there: the renderer runs under a CSP that admits neither `data:` media
 * nor an arbitrary remote origin, and inlining megabytes of base64 into a persisted
 * conversation would mean re-reading them on every session switch.
 */
export interface ChatMedia {
  kind: 'image' | 'audio';
  url: string;
  mimeType: string;
  byteLength: number;
  /** What produced it: the image prompt, or the spoken text. Used as the alt text and caption. */
  caption: string;
  /**
   * Id of the browsable copy the server kept, when it kept one. This app cannot open it, but it
   * is how the user finds the same file in the web app's file browser.
   */
  fabFileId?: string;
  /** Pixel size of a kept image, so its thumbnail holds its box before it loads. */
  width?: number;
  height?: number;
}

/**
 * A tool outcome or failed permission save, surfaced on its own rather than folded
 * into the result text.
 *
 * Both of these are things the user is entitled to see without expanding a tool call:
 * 'insufficient-credits' means they were charged nothing and the work did not happen, and
 * 'provider-substituted' means a different vendor - so a different voice - produced what they
 * are about to hear.
 */
export interface ChatToolNotice {
  kind: 'insufficient-credits' | 'provider-substituted' | 'permissions-save-failed';
  text: string;
}

export type ChatVideoJobState = GenerationJobState;

/**
 * A server-side video generation started from this conversation, as its card draws it.
 *
 * Stored per conversation by VideoJobStore the moment the server accepts the job, NOT on the
 * tool call: a reply is only written when its turn settles, and a billed job whose card died
 * with a crashed turn is the failure this exists to prevent. The card finds its row by `callId`;
 * a job whose row never made it to disk is drawn at the foot of the thread instead.
 */
export interface ChatVideoJob {
  /** The server's job id. */
  id: string;
  callId: string;
  modelId: string;
  modelName: string;
  prompt: string;
  durationSeconds: number;
  aspectRatio: string;
  resolution: string;
  /** What the approval card estimated, from the shared estimateCost rules. */
  estimatedCredits: number;
  /** What the server reserved, once it said. */
  reservedCredits?: number;
  state: ChatVideoJobState;
  /** 0-1 while running, when the provider reports it. */
  progress?: number;
  /**
   * Set on a succeeded job whose file is not playable yet ('pending_scan') or never will be
   * ('unavailable'). Absent once the clip is local.
   */
  availability?: 'pending_scan' | 'unavailable';
  /** The finished clip, downloaded into this app's media folder; never the server's URL. */
  media?: { url: string; mimeType: string; byteLength: number };
  /** The server's public error text, or why this app could not finish fetching the clip. */
  error?: string;
  /** Polling gave up on a job that never settled; the card offers to look again. */
  stalled?: boolean;
  createdAt: string;
  updatedAt: string;
}

/** What the card's Copy link button got back. */
export type ChatVideoLinkResult = { ok: true; expiresAt: string | null } | { ok: false; message: string };

/**
 * One tool the model asked for, and what running it produced.
 *
 * The loop runs in the main process: the model names a tool, main executes it locally and
 * feeds the result back, so the model never touches the filesystem itself.
 */
export interface ChatToolCall {
  id: string;
  name: string;
  input: Record<string, unknown>;
  status: ChatToolStatus;
  /** Trusted local skill result; retained so resumed replies preserve its provenance. */
  ownContent?: true;
  /** Truncated for display; the model receives the full (size-capped) result. */
  preview?: string;
  error?: string;
  /**
   * Set only while `status` is 'awaiting-approval': the token to pass back to
   * `respondToApproval`. The tool is not running and has had no effect until that answer
   * arrives, so a renderer that never answers leaves the machine untouched.
   */
  approvalId?: string;
  /** What the user is being asked to allow, ready to display. Set with `approvalId`. */
  approvalDetail?: string;
  /**
   * Set with `approvalId` on a shell call the model described: its own words on what the command
   * does. Unchecked, so a surface shows it only next to `approvalDetail`, never in its place, and
   * nothing decides on it (see isQuickApproval in watch.ts).
   */
  approvalDescription?: string;
  /**
   * Set with `approvalId` on a tool whose effect cannot be undone. The card must not offer
   * "always in this chat" for one of these, and main refuses to honour a standing approval
   * against it however the user answered an earlier identical call.
   */
  approvalIrreversible?: boolean;
  approvalAppAction?: string;
  /**
   * Set with `approvalId` when the gate gave reasons for asking (a shell call that runs a script
   * written in this session, reaches a protected location, reads a secret, ...). Each is already a
   * paragraph of `approvalDetail` below the command; kept apart so a surface showing only the
   * first line knows it would drop them.
   */
  approvalReasons?: string[];
  /** Set with `approvalId` when main will honour only an allow-once, so the card offers no "always". */
  approvalOnceOnly?: boolean;
  /**
   * Set with `approvalId` when a step beyond the approval mode raised the card, named by the step
   * that decided (`ChatApprovalWhyBy`). `reason` is one sentence, ready to display.
   */
  approvalWhy?: { by: ChatApprovalWhyBy; reason: string };
  /**
   * Set with `approvalId` when the call runs outside the sandbox (the `escape` effect) or its prompt has
   * `askInFull`. Only its own full app card may answer it, never the menu bar or a batched "Allow all".
   */
  approvalInAppOnly?: boolean;
  /**
   * Set with `approvalId` when what is being allowed is unusually broad - a request for the whole
   * home folder or a system directory. Drawn on the card as a warning; it never blocks the answer.
   */
  approvalWarning?: string;
  /**
   * Set with `approvalId` on a shell call: the SCOPE an "always" would grant, ready to display
   * beside the buttons. Capped and with its paths abbreviated, because it is written from the
   * command and a command can name any number of directories. Never a button label: the card
   * names the action on the button and puts this next to it.
   */
  approvalAlways?: string;
  /**
   * The same scope with nothing capped and no path shortened, for the card's tooltip. Set only
   * when it differs from `approvalAlways` - an abbreviated path must not be the only account of
   * what is being granted.
   */
  approvalAlwaysFull?: string;
  /**
   * Set with `approvalId` when the call can be allowed in every session: the permission rules
   * (Claude Code syntax) that the card's "Always allow" saves. Never on an irreversible call.
   */
  approvalRules?: string[];
  /**
   * Set with `approvalId` when the call can be allowed for its project: the prefix rules "Allow in this
   * project" saves, which apply to every session in that project and its worktrees.
   */
  approvalProjectRules?: string[];
  /** Set with `approvalProjectRules`: the project folder they are saved for. */
  approvalProject?: string;
  /** Set on an `app_launch` card: the folder and command that "Allow in this project" would remember. */
  approvalLaunch?: RememberedLaunch;
  /**
   * Set with `approvalId` on a shell call where only some sub-commands need a decision: those, as
   * written, each with why. The rest are already allowed, and the card's answers cover only these.
   */
  approvalParts?: { text: string; reason?: string }[];
  /**
   * Set with `approvalId` when the call can be allowed in more than one way, so the card draws
   * a split button rather than a plain "allow". The chosen option is folded into `input` before
   * the tool runs, which is what makes the settled row report what the user actually picked.
   */
  approvalChoice?: ChatApprovalChoice;
  /**
   * The change a write tool proposes, set with `approvalId` on tools that edit files. The
   * user sees it before answering; nothing has been written while this is on screen.
   */
  approvalDiff?: ChatDiff;
  /** Set instead of `approvalDiff` when one call proposes changes to several files. */
  approvalDiffs?: ChatDiff[];
  /**
   * Latest progress line while `status` is 'running'. Only the tools that take tens of seconds
   * report one: image generation polls a server-side job, and a bare spinner is
   * indistinguishable from a hang once it has been turning for half a minute.
   */
  progress?: string;
  /** Images or audio the tool produced, shown inline beneath it. */
  media?: ChatMedia[];
  /** A cost or provider outcome worth its own line; see ChatToolNotice. */
  notice?: ChatToolNotice;
  /**
   * The collapsed row's text, when the tool knows something its arguments do not say. Today
   * only session_send, whose only readable argument is a uuid: the row has to name the
   * conversation, and only the call that resolved the id knows its title.
   */
  label?: string;
  /**
   * What a write tool actually changed, set only once the bytes landed - see ChatDiff for why
   * the diff planned before the write is a truthful record of it.
   *
   * Never present on a call that failed, was declined, or was stopped by the stale-file
   * re-check. The transcript keeps this row for good, and a diff under a row for a write that
   * did not happen is a claim the reader has no way to check.
   *
   * Absent on every message stored before writes recorded one; the row then renders exactly as
   * it did then, with no diff panel.
   */
  diff?: ChatDiff;
  /** Set instead of `diff` when one call changed several files; same contract. */
  diffs?: ChatDiff[];
  /** Epoch ms. Display and diagnosis only; never sent to the model. Absent on older sessions. */
  startedAt?: number;
  endedAt?: number;
  /** What a tool that runs its own model loop spent; today only explore. */
  detail?: ChatToolDetail;
  /**
   * The model is sent a short placeholder instead of `preview`, because a later write or wider
   * read made this result stale. Never unset once set: every later request has to reproduce the
   * same bytes or the prompt cache is lost from this point on. `preview` stays for the thread.
   */
  cleared?: true;
  /**
   * Who or what decided whether this call could run, set on every call that went through the
   * approval gate and absent on one that never needed approval. Absent on older sessions too.
   */
  approval?: ChatToolApproval;
  /**
   * Hosts the sandbox proxy refused during this call on an HTTPS tunnel for not being on the list
   * (`SandboxNetworkReport.unlistedHosts`), in ASCII (punycode for an internationalized name), set
   * only by the main process from the proxy's own log. The row offers "Allow <host> for this project"
   * for each, and main adds a host only if it is listed here (main/chat/refusedHostAction.ts).
   */
  refusedHosts?: string[];
}

/** Why a call settled without anyone deciding it: the card was closed out from under it. */
export type ChatApprovalSystemReason =
  'stopped' | 'conversation-deleted' | 'app-quit' | 'moved-on' | 'unattended' | 'error';

/** The rating carried by a `judge` decision on a log entry. */
export type ChatJudgeRisk = 'low' | 'medium' | 'high';
export type ChatJudgeAuthorization = 'explicit' | 'implied' | 'none';

/**
 * Who decided a gated call. Only `user` means a person clicked the card for THIS call; every
 * other kind ran or refused it on their behalf, which is what the transcript has to be able to
 * tell apart afterwards.
 */
export type ChatApprovalDecidedBy =
  | {
      kind: 'user';
      answer: 'once' | 'always' | 'deny' | 'redirect';
      /** The label of the card option picked, on a card that offered a choice. */
      option?: string;
      /** With answer 'always': the derived rules were also saved for every session. */
      everywhere?: true;
      /** With answer 'always': the derived prefix rules were also saved for every session in the project. */
      project?: true;
      /** With answer 'once': the launch was also remembered for its project. */
      launch?: RememberedLaunch;
    }
  /** A saved permission rule; `source` names where it lives (desktop or Claude Code settings). */
  | { kind: 'rule'; rule: string; source?: string }
  /** An "Allow in this chat" given on an earlier card in this conversation. */
  | { kind: 'chat-allowance' }
  /** An app launch the user approved earlier for this project, so no card was shown. */
  | ({ kind: 'remembered-launch' } & RememberedLaunch)
  /** Let through unasked by the conversation's approval mode. */
  | { kind: 'mode'; mode: ChatApprovalMode }
  /** Approve for me opened a signed-in site the user's own messages name, so the usual card was not shown. */
  | { kind: 'named-site'; host: string }
  /**
   * An always-ask call the user plainly asked for, naming its target, in the message that opened the turn
   * (main/chat/permissions/statedConsent.ts). `targets` are its short names (`pr-merge:#12`); never the text.
   */
  | { kind: 'instructed'; targets: string[]; messageId: string }
  /** Refused before any card by the hard floor (main/chat/permissions/hardFloor.ts); `reason` says why. */
  | { kind: 'floor'; reason: string }
  /** Read-only kind: renders a `judge` entry already in the approval log, with its verdict. Nothing writes it. */
  | {
      kind: 'judge';
      model: string;
      risk: ChatJudgeRisk;
      authorized: ChatJudgeAuthorization;
      reason: string;
      /** Wall clock of the judge call, 0 for a cached verdict. */
      ms: number;
      cached: boolean;
      /** The rules the card's "Always allow" would have saved for this call. */
      rules?: string[];
    }
  | { kind: 'system'; reason: ChatApprovalSystemReason; detail?: string };

export interface ChatToolApproval {
  /** `refused`: stopped inside the tool before any approval step (a path outside the shared folders); never asked. */
  outcome: 'allowed' | 'denied' | 'refused';
  decidedBy: ChatApprovalDecidedBy;
  /** Whether a card was shown for this call. */
  asked: boolean;
  /**
   * Why the card asked when something beyond the tool itself raised it (a rule, a protected path, a loop),
   * or, in Full access, which of its stops held the call.
   */
  askedBecause?: string;
  /** ISO time the card was shown; absent when none was. */
  requestedAt?: string;
  /** ISO. */
  decidedAt: string;
  /**
   * For a shell script allowed part by part, which parts each cover settled: indices into its parts, in the
   * order the approval log's `patterns` lists them. A part an allow rule covered is in `rule`, one "Allow in
   * this chat" covered in `chat`, one the approval mode covered in `mode`.
   */
  coveredParts?: { rule: number[]; chat: number[]; mode: number[] };
  /**
   * An always-ask (hard-floor) reason this call ran without a card through: the user's instruction in the
   * turn (`instructed`) or a saved allow rule naming the action (`saved-rule`); `codes` are the reasons covered.
   */
  coveredFloor?: { by: 'instructed' | 'saved-rule'; codes: ApprovalReasonCode[] };
}

/** Sum over a sub-loop's rounds: how many requests it made and where its time went. */
export interface ChatToolDetail {
  rounds: number;
  modelMs: number;
  toolMs: number;
  /** Summed over the sub-loop's requests; absent when the server reported none. */
  usage?: ChatUsage;
}

/**
 * 'always' repeats the approval for identical later calls in the SAME conversation, kept with
 * that conversation across restarts and dropped when it is deleted. It is matched on the exact
 * request, or for a shell command on the prefix patterns or command shape it was derived into
 * (see ApprovalGate) - an approved `git status` does not carry over to `git status; rm -rf ~`.
 *
 * 'redirect' is NOT a refusal, and the difference is the whole point of it: the user wants the
 * work done, just in the conversation they are already in rather than by the tool. A denial
 * tells the model to stop and ask what to do instead, which is the opposite of what they asked
 * for, so the two settle the call with different text. See ChatApprovalOption.redirect.
 */
export type ChatApprovalDecision = 'once' | 'always' | 'deny' | 'redirect';

/**
 * One alternative on an approval card that offers a choice, as a button the user can click.
 *
 * The options are the same act done differently - not a menu of unrelated things - so the card
 * draws them as a split button: the first is the primary action and the rest sit under its
 * caret.
 */
export interface ChatApprovalOption {
  id: string;
  /** The button face, in the imperative: what clicking it does. */
  label: string;
  /** One line under the label saying what it means, since the labels hide the axis they differ on. */
  description: string;
  /**
   * A value this option needs before the call can run, prefilled with a suggestion and editable
   * on the card. Prefilled rather than derived silently so a bad guess is visible and fixable
   * BEFORE anything is created.
   */
  field?: ChatApprovalField;
  /**
   * Choosing this does NOT run the call: the user wants the work done in this conversation
   * instead. It is a redirect for this one call rather than a policy, so the card offers no
   * standing approval alongside it and none is ever recorded - the rule `irreversible` follows,
   * for a different reason.
   */
  redirect?: true;
}

export interface ChatApprovalField {
  /** Which of the tool's inputs the value lands in; also the field's testid suffix. */
  name: string;
  label: string;
  /** The suggestion, which the user may replace before answering. */
  value: string;
  /** Read-only context shown beside the field, such as the base a new branch is cut from. */
  hint?: string;
}

/** The alternatives an approval card offers. The first option is its primary action. */
export interface ChatApprovalChoice {
  options: ChatApprovalOption[];
}

/** What the user clicked on an approval card, answered back through `respondToApproval`. */
export interface ChatApprovalAnswer {
  decision: ChatApprovalDecision;
  /** Which of the card's options; absent on a card that offered none. */
  optionId?: string;
  /** What the user left in the chosen option's field, when it had one. */
  value?: string;
  /**
   * An `ask_user` card's replies, one per question, sent with decision 'once'. A 'deny' on that
   * card is Skip. Question cards ride the approval channel because they wait on the user the
   * same way: same id, same gate, same needs-action status.
   */
  answers?: ChatQuestionAnswer[];
  /**
   * What the user typed into an MCP server card's secret fields, keyed by the names the card
   * showed. Renderer -> main only: main hands the values to the server store and drops them, and
   * they are never put back on the call, in the transcript, or in anything the model reads.
   */
  secrets?: { env?: Record<string, string>; headers?: Record<string, string> };
  /**
   * With decision 'always': also save the card's `approvalRules` as user-level allow rules, for
   * every later session. Main saves the rules it derived itself; this only says yes to them.
   */
  everywhere?: boolean;
  /** The rule chosen when a card offers more than one user-wide permission. */
  everywhereRule?: string;
  /** With decision 'always': also save the card's `approvalProjectRules` for its project. */
  project?: boolean;
  /** With decision 'once' on a card that offers `approvalLaunch`: also remember that launch for its project. */
  rememberLaunch?: true;
  /** With decision 'deny': what the user typed for the agent to do instead. Main trims and caps it. */
  note?: string;
}

/**
 * What the user attached to a turn: an image the model looks at, or a text file inlined into
 * the prompt. A PDF is stored whole but reaches the model as its extracted text.
 *
 * Deliberately NOT the same thing as the file tools. The tools are the model going and looking
 * for something; an attachment is the user handing something over - "here is the screenshot of
 * the bug" - and it is in the turn whether or not any folder is shared.
 *
 * The bytes are NOT here. They live beside the session on disk (see main/chat/AttachmentStore),
 * because this descriptor is what gets persisted into the session JSON, and that file is read
 * in full every time the sidebar lists conversations.
 */
export type ChatAttachmentKind = 'image' | 'text' | 'pdf';

export interface ChatAttachment {
  id: string;
  kind: ChatAttachmentKind;
  /** Basename, or a generated name for a pasted image. Safe to render: control characters and quotes are stripped. */
  name: string;
  mediaType: string;
  /** Size of what the model receives. For a truncated text file this is smaller than `sourceBytes`. */
  byteSize: number;
  /** Size of the file the user picked, before truncation or downscaling. */
  sourceBytes: number;
  /** Set when the file was too big to send whole; the model is told so in the attachment itself. */
  truncated?: boolean;
  /** Page count, for a PDF. */
  pages?: number;
}

/**
 * One file on its way in, before it is classified and capped.
 *
 * Two shapes because the three entry paths genuinely differ: the picker and a drop both name a
 * file on disk, so main reads it (and can read only the first slice of a huge log). A pasted
 * screenshot exists only in the clipboard, so its bytes cross IPC.
 */
export type ChatAttachmentInput =
  { source: 'path'; path: string } | { source: 'bytes'; name: string; mediaType?: string; data: Uint8Array };

/** Attachments that made it in, plus the ones that did not and why - a silent drop is worse than a refusal. */
export interface AddAttachmentsResult {
  attachments: ChatAttachment[];
  rejected: { name: string; reason: string }[];
}

/**
 * A file that did not reach the host for a reason that may pass (the connection dropped, the
 * host was busy), unlike a rejection, which is the host's verdict on the file itself. `input` is
 * what to hand back to addAttachments to try again.
 */
export type FailedAttachmentUpload = { name: string; reason: string; input: ChatAttachmentInput };

/** An addAttachments or pickAttachments batch once it settles; a cancelled file is in none of the lists. */
export interface AttachmentUploadResult extends AddAttachmentsResult {
  failed: FailedAttachmentUpload[];
}

/** One file of a batch on its way to the host; `sentBytes` counts what the host has acknowledged. */
export type AttachmentUploadFile = {
  name: string;
  totalBytes: number;
  sentBytes: number;
  state: 'queued' | 'uploading' | 'done';
};

/**
 * Where one addAttachments or pickAttachments batch stands, sent whole on each change. `files`
 * keeps the batch's order, which is also the index cancelAttachmentUpload takes.
 */
export type AttachmentUploadProgress = { batchId: string; files: AttachmentUploadFile[] };

/**
 * An image in the thread, as the image context menu names it to main.
 *
 * Never a filesystem path: main resolves 'media' and 'attachment' through the stores that wrote
 * them, so a crafted ref can only reach a file the app itself saved. 'remote' is an image a
 * reply links by URL; nothing about it is on disk, so only its Markdown can be copied.
 */
export type ChatImageRef =
  | { source: 'media'; url: string; nameHint?: 'screenshot' | 'image' }
  | { source: 'attachment'; sessionId: string; attachmentId: string; mediaType: string; name: string }
  | { source: 'remote'; url: string };

export type ChatImageAction = 'copy' | 'save' | 'copy-path' | 'copy-markdown' | 'reveal';

/** `done` is false when the user cancelled a save dialog. */
export type ChatImageActionResult = { ok: true; done: boolean } | { ok: false; error: string };

/** `revealed` when the file would run rather than open, and was shown in its folder instead. */
export type ChatFilePathOpenResult = { ok: true; opened: 'opened' | 'revealed' } | { ok: false; error: string };

/** What a file link's context menu can do besides open and attach, each run in main. */
export type ChatFilePathAction = 'copy-path' | 'copy-relative-path' | 'copy-markdown' | 'reveal';
export type ChatFilePathActionResult = { ok: true } | { ok: false; error: string };

/**
 * A path a reply names, as the Files pane shows it. `path` is absolute. `text` holds at most the
 * first MAX_VIEW_BYTES (main/chat/filePathLinks.ts), with `truncated` set when the file is longer;
 * `line` is the line a cited `file.ts:12` names. A folder or binary file carries no content.
 */
export type ChatFileView =
  | { kind: 'text'; path: string; name: string; size: number; text: string; truncated: boolean; line?: number }
  | { kind: 'directory' | 'binary'; path: string; name: string; size: number }
  | { kind: 'error'; error: string };

/**
 * Everything the artifact card needs to draw one, whether it came out of a reply or back off
 * the server.
 *
 * Only a subset is RENDERED (see the renderer's ArtifactCard): an artifact body is code the
 * model wrote, and this app has a filesystem and a shell behind its preload bridge, so a type
 * renders only where its content can run with no reach into this process. The rest is shown as
 * source. `type` is the server's ArtifactType vocabulary, held as a plain string so this file
 * stays free of core imports (see the header).
 */
export interface ChatArtifactView {
  id: string;
  /** Server artifact type: 'html', 'react', 'svg', 'mermaid', 'code', 'python', ... */
  type: string;
  title: string;
  /** The body, verbatim. Never rendered as markup except through an isolated frame. */
  content: string;
  /**
   * How the copy on the server went. Only a reply's artifact carries one - a row read back out
   * of the library is on the server by definition, so saying so there would be noise.
   */
  save?: ChatArtifactSave;
  /**
   * How SHARING this artifact went, which is a different act from saving it and carries
   * different consequences. Only ever set by an explicit user publish or by reading the
   * publication back; absent means nobody has asked.
   */
  publish?: ChatArtifactPublish;
}

/** What an <artifact> block in a reply became, with the fields only a reply's artifact has. */
export interface ChatArtifact extends ChatArtifactView {
  /** The model's own `identifier` attribute, when it gave one. Its handle for an update. */
  identifier?: string;
  /** The `type` attribute verbatim, so the markup can be rebuilt for the next turn. */
  mimeType: string;
  language?: string;
  /** A mirrored web reply still streaming this artifact: its body is not here yet. */
  writing?: true;
}

/**
 * A file the user attached to a prompt on the web, by its web file id. The sync carries the id only;
 * name, size and a local copy of an image are filled in when the message is first viewed
 * (main/claudeImport/webParts.ts), so a long history never pulls its files at sync time.
 */
export interface ChatWebFile {
  id: string;
  name?: string;
  mimeType?: string;
  byteSize?: number;
  /** The web no longer has the file. */
  missing?: true;
  /** `b4m-media://` copy of an attached image, once downloaded. Never a signed URL. */
  mediaUrl?: string;
}

/** A file a web reply generated, by its generated-bucket key. Resolved as lazily as ChatWebFile. */
export interface ChatWebMedia {
  key: string;
  /** 'file' is anything the thread cannot play inline (a spreadsheet, a video): a tile with Download. */
  kind: 'image' | 'audio' | 'file';
  mimeType: string;
  /** `b4m-media://` copy of an image or clip, once downloaded. Never a signed URL. */
  mediaUrl?: string;
  /** Size of the downloaded copy. */
  byteLength?: number;
}

/**
 * The parts of a web chat message that stay on the web until viewed. The quest id is what the
 * files route and the media signer are asked about.
 */
export interface ChatWebParts {
  questId: string;
  files?: ChatWebFile[];
  media?: ChatWebMedia[];
}

/**
 * What resolving a message's web parts came to: the parts as they now stand (null when the message
 * is not a web one), the file ids and media keys that could not be read, and whether the web was
 * unreachable, in which case nothing was read.
 */
export interface ChatWebPartsResult {
  web: ChatWebParts | null;
  failed: string[];
  offline: boolean;
}

/**
 * One row of the artifact library, WITHOUT its body.
 *
 * `GET /api/artifacts` returns artifact documents only - the bodies live in their own
 * collection and come back from `GET /api/artifacts/{id}?includeContent=true`. That split is
 * kept rather than papered over: a library of fifty artifacts should not pull fifty HTML files
 * across to draw a list of titles.
 */
export interface ChatArtifactSummary {
  id: string;
  title: string;
  type: string;
  /** ISO timestamp from the server row. */
  createdAt: string;
  /** ISO timestamp; equal to createdAt on a row never edited. */
  updatedAt: string;
  description?: string;
  /** Made by a desktop client (tagged `desktop`, see ArtifactPublisher) or anywhere else. */
  origin: ChatArtifactOrigin;
  /** The server's current version number, when the row carries one. */
  currentVersion?: number;
  /** The local session a desktop artifact was made in, from `metadata.desktopSessionId`. */
  desktopSessionId?: string;
  /** Its newest live published page, or null when nothing is published. Absent on a server that predates it. */
  live?: ChatArtifactLive | null;
  /** The notebook or project it was made in, or null for one made through the API. Absent on a server that predates it. */
  source?: ChatArtifactSource | null;
}

/** Where an artifact came from, as the list row reports it. A notebook wins over a project. */
export interface ChatArtifactSource {
  kind: 'notebook' | 'project';
  /** False when the notebook or project has since been deleted. */
  exists: boolean;
  /** Null when the server withholds it (the caller cannot open the source). */
  name: string | null;
}

export type ChatArtifactOrigin = 'desktop' | 'web';

/**
 * Who can open a live page. A gate outranks visibility: a passphrase-gated public page is
 * `passphrase`. Mirrors `ArtifactAccessLevel` in `@bike4mind/common`, kept here because this
 * file stays free of core imports.
 */
export type ChatArtifactAccessLevel = 'public' | 'organization' | 'project' | 'private' | 'passphrase' | 'domain';

/** `live`: at least one live page links back to the artifact. Mirrors `ArtifactLiveStatusFilter`. */
export type ChatArtifactLiveStatus = 'live' | 'notPublished';

/** The newest live page of an artifact. Mirrors `ArtifactLiveState`, with an absolute `url`. */
export interface ChatArtifactLive {
  /** The page's id on the publish routes, which change a live page in place. */
  publicId: string;
  /** Absolute, shareable. */
  url: string;
  visibility: ChatArtifactAccessLevel;
  /** A gate on the page that Desktop cannot edit, or null. */
  gateKind: 'passphrase' | 'domain' | null;
  access: ChatArtifactAccessLevel;
  viewCount: number;
  /** Views on each of the last 7 UTC days, oldest first; zeros from a server that predates it. */
  viewsLast7Days: number[];
  /** ISO time of the last counted view; null when none was recorded or the server predates it. */
  lastViewedAt: string | null;
  /** Whether `readArtifactThumbnail` has a picture to ask for. The signed link itself stays in main. */
  hasThumbnail?: boolean;
  /** How many live pages link back to the artifact (one may be published under several slugs). */
  liveCount: number;
  publishedAt?: string;
}

/**
 * The types the Artifacts place offers as filters, and the ones its sidebar counts. The server's
 * `types` route lists its registry but no per-type counts, so this is the short list people
 * actually make; a type not listed still shows under "All types".
 */
export const ARTIFACT_FILTER_TYPES: readonly string[] = [
  'html',
  'react',
  'mermaid',
  'recharts',
  'code',
  'python',
  'svg',
];

/** Change who can open a live page in place, keeping its link. `clearGate` drops a passphrase or domain gate. */
export interface ChatArtifactAccessChange {
  publicId: string;
  visibility: ChatArtifactPublishVisibility;
  clearGate: boolean;
}

/** Counts for the sidebar's Status and Access rows. Mirrors `ArtifactListFacets`. */
export interface ChatArtifactFacets {
  all: number;
  live: number;
  notPublished: number;
  byAccess: Record<ChatArtifactAccessLevel, number>;
}

export type ChatArtifactSortBy = 'updatedAt' | 'createdAt' | 'title' | 'type';

/** One page of the account's artifacts; every field is optional and narrows the server query. */
export interface ChatArtifactListQuery {
  offset?: number;
  limit?: number;
  search?: string;
  /** Several match any of them. */
  type?: string | string[];
  origin?: ChatArtifactOrigin;
  sortBy?: ChatArtifactSortBy;
  sortOrder?: 'asc' | 'desc';
  liveStatus?: ChatArtifactLiveStatus;
  /** Several match any of them. */
  access?: ChatArtifactAccessLevel | ChatArtifactAccessLevel[];
  /** Ask for `facets` on the answer. The renderer sets it on the first page of a query only. */
  facets?: boolean;
}

/**
 * The answer to `listArtifacts`.
 *
 * `error` set means the library could not be READ - offline, signed out, server error - and
 * says nothing about what is stored. An empty list with no error is the other case: the server
 * answered and nothing matches. The place distinguishes them, because "try again" is only useful
 * advice for the first.
 */
export interface ChatArtifactLibrary {
  artifacts: ChatArtifactSummary[];
  /** Total matching rows on the server, which may exceed what `artifacts` holds. */
  total: number;
  /** Whether a later page exists past this one. */
  hasMore: boolean;
  /** Present when the query asked for `facets`. */
  facets?: ChatArtifactFacets;
  error?: string;
}

/** How many artifacts the account has per origin, for the place's sidebar. */
export interface ChatArtifactCounts {
  all: number;
  desktop: number;
  web: number;
  /** Per server artifact type, under the origin the query named. Absent types had a count of zero. */
  types?: Record<string, number>;
  error?: string;
}

/** What `artifactCounts` narrows its type counts by. */
export interface ChatArtifactCountsQuery {
  origin?: ChatArtifactOrigin;
}

/**
 * The outcome of an action on a library artifact. Failures are values, never rejections, so the
 * place can say what went wrong next to the thing the user clicked.
 */
export type ChatArtifactActionResult = { ok: true } | { ok: false; error: string };

/** `unpublishArtifact`'s outcome: how many live pages came down. */
export type ChatArtifactUnpublishResult = { ok: true; unpublished: number } | { ok: false; error: string };

/** `downloadArtifact`'s outcome. `canceled` is the user closing the save dialog, not a failure. */
export type ChatArtifactDownloadResult =
  { status: 'saved'; path: string } | { status: 'canceled' } | { status: 'failed'; error: string };

export interface ChatArtifactVersionSummary {
  version: number;
  /** ISO timestamp. */
  createdAt: string;
  versionTag?: string;
  changeDescription?: string;
}

/** The answer to `listArtifactVersions`, newest first. */
export interface ChatArtifactVersions {
  versions: ChatArtifactVersionSummary[];
  error?: string;
}

/** The answer to `readArtifactVersion`: one version's body, or why it could not be fetched. */
export interface ChatArtifactVersionContent {
  version?: { version: number; content: string; createdAt: string };
  error?: string;
}

/** The answer to `readArtifact`: the body for one row, or why it could not be fetched. */
export interface ChatArtifactContent {
  artifact?: ChatArtifactView;
  error?: string;
}

/**
 * Whether the server kept a copy, shown on the card.
 *
 * Reported rather than left silent because the outcomes differ for the user: a desktop
 * conversation is otherwise local-only, so saving is the one thing that makes an artifact
 * reachable from the web app, and a failure means it exists here and nowhere else.
 */
export interface ChatArtifactSave {
  status: 'saved' | 'failed' | 'disabled';
  /** Why it did not save. Set on 'failed' and 'disabled'. */
  reason?: string;
}

/**
 * The visibility rungs a desktop publish may pick.
 *
 * The user tier's `allowedOverrides` in the server's SCOPE_POLICY, narrowed to the three a
 * desktop session can actually resolve: it publishes under `tier: 'user'` with the signed-in
 * account as the scope, so the project rung has no scope to name here.
 */
export type ChatArtifactPublishVisibility = 'private' | 'organization' | 'public';

/**
 * Where a publish ended up.
 *
 * Shaped after ChatArtifactSave - a status plus a human reason - because the discrimination is
 * what the user acts on. The statuses are split finer than saving's because the remedies
 * genuinely differ: `rejected` carries the violations that say what to fix, `quota` is a limit
 * the account reached rather than a fault, and `unknown` exists because publishing is
 * outward-facing. If finalize's answer never arrived, the page may or may not be reachable by
 * other people, and telling the user either "it is published" or "it is not" would be a guess
 * about who can see their content. Saying so is the only honest option.
 */
export interface ChatArtifactPublish {
  status: 'published' | 'rejected' | 'quota' | 'failed' | 'unknown';
  /** Absolute, shareable. Set on 'published' only. */
  url?: string;
  /** What the server actually resolved, which may be stricter than what was asked for. */
  visibility?: ChatArtifactPublishVisibility;
  publishedAt?: string;
  /** The page's stable identifier from finalize, so access can be changed before any list refresh. */
  publicId?: string;
  /** Plain-language account of a non-'published' outcome. */
  reason?: string;
  /**
   * Set on 'rejected'. The server's own shape, not a copy of it: these cross IPC verbatim so
   * the panel can show what `validateBundle` actually objected to.
   */
  violations?: ValidationViolation[];
}

/** What the renderer asks for when the user confirms a publish. */
export interface ChatArtifactPublishRequest {
  artifactId: string;
  type: string;
  title: string;
  content: string;
  visibility: ChatArtifactPublishVisibility;
}

/**
 * Which of the three steps is in flight, pushed so a large bundle is not a frozen card.
 *
 * `done` is terminal and carries the outcome, so a renderer that only listens to this channel
 * still ends up with the same state the invoke resolves to.
 */
export interface ChatArtifactPublishProgress {
  artifactId: string;
  step: 'requesting' | 'uploading' | 'finalizing' | 'done';
  result?: ChatArtifactPublish;
}

/**
 * Where a relayed message came from, and how far down an agent-to-agent chain it is.
 *
 * `hops` is the whole cycle bound. Messaging makes the session graph cyclic - A can message B
 * and B can message A - so neither of the spawn caps applies: nothing about that exchange is a
 * tree, and no parent is left to stop it. Each relay starts a turn one hop deeper than the turn
 * that sent it, and a turn at the limit cannot send at all, so any chain of relayed messages is
 * finite by construction. A turn the USER typed is hop 0 again: a person spending their own
 * attention is not a runaway, which is the same line MAX_CONCURRENT_SPAWNED draws.
 */
export interface ChatRelayOrigin {
  fromSessionId: string;
  /** The sending conversation's title as it was at send time, for the row that names it. */
  fromTitle: string;
  hops: number;
  /** The sender's project folder name, set only when it is not the receiver's project. */
  fromProject?: string;
  /** The sender asked to be told when the turn this message runs in ends. */
  notify?: boolean;
  /**
   * 'done' is the app's own notice back to a sender that asked for `notify`: the receiver's
   * turn ended. Its text is app-written, never the receiver's words. Absent on a message.
   */
  kind?: 'done';
}

/**
 * A relay waiting for the receiving conversation's user to let it in.
 *
 * Held rather than queued when delivering it could let the sender reach something its own user
 * never allowed: a receiver in a different project works in other folders, and a receiver in a
 * looser approval mode would run tools the sender would have had to ask for. See relayHoldReason.
 * In memory only, like the queue: a hold outliving a restart would surface hours later.
 */
export interface ChatHeldRelay {
  id: string;
  /** The receiving conversation. */
  sessionId: string;
  text: string;
  relay: ChatRelayOrigin;
  heldAt: string;
  reason: ChatRelayHoldReason;
}

export type ChatRelayHoldReason = 'other-project' | 'looser-mode';

/**
 * A turn the APP started rather than anyone typing it. Carried on the queue entry and on the
 * message it becomes, so the thread can say who started it.
 *
 * 'auto-fix' runs on the user's standing instruction for a pull request (see main/pr/autoFix.ts),
 * and a guard holds it to the rules they agreed to (no force-push, no merge). 'auto-review' re-reviews
 * someone else's PR on the same kind of standing instruction (see main/pr/autoReview.ts), and its guard
 * forbids pushing and merging altogether. 'background-exit'
 * tells the model a background command it started has ended (see main/chat/backgroundWake.ts).
 * 'loop-runner' works one ticket of a loop stage that runs on this machine (see main/loops).
 * 'local-loop' is a run of a loop Desktop owns, ticket or triage (see main/loops/local).
 * 'agents-settled' tells an Orchestrate parent that every agent it started has stopped running
 * (see main/chat/agentWake.ts).
 */
export type ChatAutomaticOrigin =
  | {
      kind: 'auto-fix';
      prUrl: string;
      prNumber: number;
      /** One line for the thread's collapsed row, e.g. "2 failing checks on #611". */
      summary: string;
    }
  | {
      kind: 'auto-review';
      prUrl: string;
      prNumber: number;
      /** One line for the thread's collapsed row, e.g. "approval dismissed on #611". */
      summary: string;
    }
  | {
      kind: 'background-exit';
      processIds: string[];
      /** One line for the thread's collapsed row, e.g. "[a1b2c3d4] exited 0". */
      summary: string;
    }
  | {
      kind: 'loop-runner';
      loopId: string;
      ticketId: string;
      /** The server's run id; tagged on this session's completion requests for credit attribution. */
      runId: string;
      /** One line for the thread's collapsed row: the ticket's title. */
      summary: string;
    }
  | {
      kind: 'local-loop';
      loopId: string;
      /** Absent on a triage run. */
      ticketId?: string;
      /** A local run id: never sent to the server, which knows nothing of Desktop loops. */
      runId: string;
      summary: string;
    }
  | {
      kind: 'agents-settled';
      /** The agents whose turns ended since the parent was last woken. */
      sessionIds: string[];
      /** One line for the thread's collapsed row, e.g. "3 agents: 2 done, 1 failed". */
      summary: string;
    };

/** The structured half of a settled child's report, for the thread's card. See ChatMessage.childReport. */
export interface ChatChildReport {
  sessionId: string;
  title: string;
  outcome: ChildOutcome;
  /** The child's worktree branch; absent when it shared its parent's folder. */
  branch?: string;
  /** Short HEAD of that worktree; absent when git was slow, absent or the child has no worktree. */
  headSha?: string;
  /** The child's last reply, cut by childReport.ts cutReply (see replyTruncated). Untrusted text from another session. */
  reply?: string;
  /** The reply was cut at the cap; the rest is in the child's own session. */
  replyTruncated?: boolean;
}

/** What a waiting child is blocked on, for its live card in the parent's thread. See ChatMessage.childWaiting. */
export interface ChatChildWaiting {
  sessionId: string;
  reason?: 'approval' | 'decision' | 'message';
  /** The parked call, e.g. "Run gh pr merge 12". Withheld when a device-local child reports to a hosted parent. */
  summary?: string;
}

/** Marks a prompt the renderer drew before main stored it; main assigns the real id. */
export const OPTIMISTIC_ID_PREFIX = 'pending-';

export interface ChatMessage {
  id: string;
  role: ChatRole;
  content: string;
  createdAt: string;
  /** Tools this assistant turn ran, in the order the model asked for them. */
  toolCalls?: ChatToolCall[];
  /**
   * The same turn split the way it was PRODUCED: one entry per tool round, each carrying that
   * round's prose and the calls it went on to make.
   *
   * `content` and `toolCalls` stay the flattened view, because that is what the request builder,
   * the plain-text transcript and search all want. This is what the thread reads to draw a reply
   * in the order it happened rather than every tool row piled up after every word.
   *
   * Absent on messages stored before rounds were recorded, and on a message that ran no tools and
   * showed no reasoning. A reader that finds it missing has to fall back to `content` then `toolCalls`: the
   * ordering was never captured for those and cannot be recovered.
   */
  rounds?: ChatReplyRound[];
  /** The model an assistant reply started on; a continuation on another model does not change it. Absent on older replies. */
  model?: string;
  /** What the whole reply cost, summed over its requests, on assistant messages. Never sent to the model. */
  usage?: ChatUsage;
  /**
   * A plain reply's one request: its server request id and settled charge, which a reply with
   * `rounds` keeps per round instead (see ChatReplyRound.requestId). Absent on older replies.
   */
  requestId?: string;
  settled?: ChatSettledCharge;
  /** How long the reply took and how much of it was thinking, on every assistant reply; absent on older ones. */
  stats?: ChatReplyStats;
  /** When the reply's last request refreshed the server's prompt cache, and for how long; see ChatPromptCacheStamp. */
  promptCache?: ChatPromptCacheStamp;
  contextSnapshot?: import('./contextBreakdown').ContextSnapshot;
  /**
   * Provider-shaped reasoning blocks (Anthropic extended thinking). Opaque: they are replayed
   * verbatim into the next request, because dropping them breaks thinking-plus-tools turns.
   */
  thinking?: unknown[];
  /**
   * Normalized reason generation ended, on assistant messages. 'max_tokens' means the reply
   * was CUT OFF rather than finished; 'aborted' is this client stopping it. The three values
   * `isTurnBudgetStop` covers mean the agent loop's own budget ran out mid-task.
   */
  stopReason?: string;
  /** The model that hit the context limit, even when the request produced no round. Null for a CLI engine. */
  contextLimitModel?: string | null;
  /** Set instead of a reply when the turn failed; the message is kept so the thread shows why. */
  error?: string;
  /**
   * On an orchestrating parent's reply that called quest_complete successfully: this reply is the
   * job's final summary, and the finale points at it. Absent on every other message.
   */
  questComplete?: true;
  /** Files the user attached to this turn. Only ever on a user message. */
  attachments?: ChatAttachment[];
  /**
   * Written by the app rather than typed by anyone: today only a spawned session reporting back
   * to the conversation that started it.
   *
   * It carries `role: 'user'` because that is the only way out-of-band information reaches a
   * stateless completions endpoint, but it is not the user talking, and the thread draws it as a
   * notice rather than as their words.
   */
  system?: boolean;
  /**
   * Set with `system` when the text came from another conversation via session_send, naming
   * which one. It is what stops a relayed message reading as the user's own words, in the
   * thread and on the wire alike.
   */
  relay?: ChatRelayOrigin;
  /** Set with `system` when the app started this turn on its own; see ChatAutomaticOrigin. */
  automatic?: ChatAutomaticOrigin;
  /**
   * Set on a spawned session's first prompt, which the parent conversation's model wrote. The
   * thread still draws it as the prompt, but nothing that trusts what the user typed counts it:
   * a session mention in it must not open another project to session_read (ChatService.knownTo).
   */
  seed?: true;
  /**
   * What the person typed in this app's composer, without any quote above it; set only by the user-message
   * build in ChatService.acceptTurn. A named site is read from this alone, so a message stored without it
   * names none.
   */
  typedText?: string;
  /**
   * What the THREAD shows in place of `content`, on messages the app wrote rather than either
   * speaker.
   *
   * `content` stays the model's copy, for the same reason `skill` leaves it alone: the transcript
   * is what the next request replays, and a spawned session's report is only useful to the model
   * if it still carries the id that session_read needs. That id and that tool name are exactly
   * what the user does not want to read, so the two audiences get two strings.
   *
   * Absent on messages stored before this field existed, and on every message nobody writes a
   * user-facing wording for. A reader that finds it missing falls back to `content`.
   */
  display?: string;
  /**
   * Set with `system` on the message a side chat opens with, naming the conversation it was
   * branched from, so the thread can say so and link back. See ChatService.startSideChat.
   */
  sideChatOf?: { sessionId: string; title: string };
  /**
   * Set with `system` on the report a settled spawned session leaves in its parent, so the thread
   * can draw it as a card without parsing `content` (the model's copy). See
   * ChatService.reportSettledAgent; withheld whole from a hosted parent of a device-local child
   * (flushChildReports). Absent on reports stored before this field existed, and on waiting notices.
   */
  childReport?: ChatChildReport;
  /** The child this settled report is from. Set even when `childReport` is withheld from a hosted parent. */
  reportedChildId?: string;
  /** A notice the startup sweep left about work the host stopped under; see host/recovery/startupSweep. */
  hostStopped?: true;
  /**
   * Set with `system` on the notice a spawned session leaves when it starts waiting on the user,
   * so the thread can fold every notice from one child into its live card (ChildSessionCards).
   * Absent on notices stored before this field existed. See ChatService.noteChildWaiting.
   */
  childWaiting?: ChatChildWaiting;
  /**
   * Artifacts parsed out of this reply. Their markup is NOT in `content`, which holds the prose
   * around them; the wire rebuilds it from here (restoreArtifactMarkup) so the model still sees
   * its own artifact on a follow-up while the body is stored exactly once.
   */
  artifacts?: ChatArtifact[];
  /** Set on a message mirrored from a Bike4Mind web chat; see ChatWebParts. */
  web?: ChatWebParts;
  /**
   * Set on the one message that marks a context boundary. See ChatContextBoundary.
   *
   * It is a marker rather than a property of the message after it, so `/clear` and `/compact`
   * produce the same shape: one message, differing only in whether it carries a summary.
   */
  boundary?: ChatContextBoundary;
  /**
   * Set when this user turn was a `/skill` invocation rather than typed prose.
   *
   * `content` still holds the EXPANDED body, because that is what the model was asked and the
   * transcript is what the next request replays - storing the short form would mean the model
   * loses the instructions it was following on the very next turn. This field is what lets the
   * thread draw the turn as "/review src/foo.ts" with the expansion folded away, so the user can
   * see which skill ran instead of a screen of prose they never wrote.
   */
  skill?: ChatMessageSkill;
  /**
   * App-written context the model reads with this user turn, never drawn in the thread: today
   * only what the user did with a spawn suggestion since the last turn. Stored rather than added
   * per request so the replayed history stays byte-identical and the prompt cache holds.
   */
  notes?: string[];
  /**
   * On a user turn of a deferred-tools conversation: the optional tools offered from this turn on
   * and the guidance that goes with them. Stored for the same reason as `notes`; see
   * chat/deferredTools.ts for how a request replays it.
   */
  toolState?: ChatToolState;
  /**
   * On an assistant reply from a deferred-tools turn. Its calls were sent after that turn's tool
   * changes, so a replay keeps them as they were; a call from any other turn gets an addition
   * before it when its tool is not active there (chat/deferredTools.ts insertToolChanges).
   */
  deferred?: boolean;
}

export interface ChatToolState {
  /** Optional tool names, sorted. The core tools are always loaded and never listed. */
  tools: string[];
  /** The tool and access guidance, read by the model as a reminder on this turn. */
  text: string;
}

/**
 * A point in the transcript the model is shown nothing before.
 *
 * `/clear` and `/compact` are the same mechanism with one difference: whether a summary rides
 * across. So the boundary is ONE message - `kind` says which command wrote it, and `content`
 * holds the summary on a compaction and is empty on a clear. Adding a third command that keeps
 * some other form of carry-over is then a new `kind`, not a second mechanism.
 *
 * Nothing is deleted. The messages before a boundary stay in the session file and in the
 * transcript, folded away: a session is the user's record of their own work, and neither
 * command is a delete. What changes is only what goes on the wire - see messagesSinceBoundary.
 */
export interface ChatContextBoundary {
  kind: 'clear' | 'compact';
  /** Set when the conversation compacted itself at its context limit rather than on `/compact`. */
  automatic?: boolean;
  /**
   * Compact only: the first of the latest turns kept verbatim instead of summarised. Those turns
   * sit just before this marker in the message list and are sent right after it - see
   * messagesSinceBoundary. Absent when nothing was kept.
   */
  keptFrom?: string;
  /**
   * Compact only: what the user typed before this point, verbatim and oldest first, carried
   * forward from every earlier compaction. Written by the app, never by the summariser, so a
   * standing instruction cannot be paraphrased away. See compaction.carriedUserMessages.
   */
  userMessages?: string[];
}

/** Index of the most recent boundary marker, or -1 when the conversation has none. */
export function lastBoundaryIndex(messages: readonly ChatMessage[]): number {
  for (let index = messages.length - 1; index >= 0; index--) {
    if (messages[index].boundary) return index;
  }
  return -1;
}

/**
 * The history a request may carry: everything from the most recent boundary on, the marker
 * included so a compaction's summary is the first thing the model reads.
 *
 * The marker is INCLUSIVE and a later boundary supersedes an earlier one, which is what makes
 * compacting a compacted conversation work without any bookkeeping: the scan only ever finds
 * the last marker, and everything the previous summary stood for is already behind it.
 *
 * A compaction that kept its latest turns (boundary.keptFrom) moves them to just after the
 * marker: they come after the summary in time, and the summary does not cover them.
 */
export function messagesSinceBoundary(messages: readonly ChatMessage[]): readonly ChatMessage[] {
  const index = lastBoundaryIndex(messages);
  if (index < 0) return messages;
  const marker = messages[index]!;
  const keptFrom = marker.boundary?.keptFrom;
  const kept = keptFrom === undefined ? -1 : messages.findIndex(message => message.id === keptFrom);
  if (kept < 0 || kept >= index) return messages.slice(index);
  return [marker, ...messages.slice(kept, index), ...messages.slice(index + 1)];
}

/** Which skill a user turn ran. See ChatMessage.skill. */
export interface ChatMessageSkill {
  name: string;
  /** Whatever followed the name, verbatim. Absent when the skill was run bare. */
  args?: string;
  /** 'project' means these instructions came out of the repository, not the user's own folder. */
  source: SkillSource;
  /** A Skill Market import, written by someone else, so its body is framed as theirs. */
  imported?: true;
}

export type BackgroundProcessStatus = 'running' | 'exited' | 'killed' | 'failed';

/**
 * A command started with `bash_background` and left running past the turn that started it.
 *
 * These live in the main process and ONLY in memory: nothing is persisted, and nothing
 * survives a restart. Every exit path kills the process group, so a handle here always refers
 * to something that either is running now or ended during this run of the app.
 */
export interface BackgroundProcessInfo {
  /** Short handle the model passes to `bash_output` and `bash_kill`. */
  id: string;
  sessionId: string;
  command: string;
  cwd: string;
  status: BackgroundProcessStatus;
  startedAt: string;
  endedAt?: string;
  exitCode?: number | null;
  signal?: string | null;
  /** Characters of output currently retained; the buffer keeps a bounded tail. */
  bufferedChars: number;
  /** Characters produced but discarded by that cap. */
  droppedChars: number;
  /** Set when the process could not be spawned at all. */
  error?: string;
}

/**
 * The answer to moving a running foreground command to the background.
 *
 * A refusal is a result rather than a thrown error: a command that finished a moment before the
 * click, and one turned away by the background process cap, are both things the user asked for
 * and is entitled to read back.
 */
export type ChatMoveToBackgroundResult = { ok: true; process: BackgroundProcessInfo } | { ok: false; message: string };

/**
 * How deep the spawn chain may go. A session the user made is depth 0, so this admits a child
 * and a grandchild and refuses the next one.
 *
 * Read off the child's stored `origin.depth` rather than walked back up the parent chain,
 * because a parent can be deleted mid-run and a cap that stops being enforceable when a row
 * disappears is not a cap.
 */
export const MAX_SPAWN_DEPTH = 2;

/**
 * Whether a session is an agent its parent started, as opposed to a top-level conversation or a
 * side chat the user drives. The agent surfaces (background panel, roster, quest readiness)
 * list only these; the sidebar still nests every child under its parent.
 */
export function isAgentSession(session: { origin?: Pick<ChatSessionOrigin, 'kind'> }): boolean {
  return session.origin !== undefined && session.origin.kind !== 'side-chat';
}

/** Whether this session may still start one under MAX_SPAWN_DEPTH. */
export function canSpawnDeeper(session: { origin?: Pick<ChatSessionOrigin, 'depth'> }): boolean {
  return (session.origin?.depth ?? 0) < MAX_SPAWN_DEPTH;
}

/**
 * Orchestrate in effect, not merely switched on: a session at the depth cap could start no
 * agent, so it keeps its ordinary prompt and gated start whatever the flag says.
 */
export function orchestratesAgents(session: Pick<ChatSessionMeta, 'orchestrate' | 'origin'>): boolean {
  return session.orchestrate === true && canSpawnDeeper(session);
}

/**
 * Whether this session is an orchestrator, for surfaces that present it as one (Agent View, the
 * sidebar). Unlike the live roster, which empties as agents are archived, `orchestrator` lasts until
 * the user turns Orchestrate off; a file from before `orchestrate` persisted may carry only this mark.
 */
export function isOrchestratorSession(session: Pick<ChatSessionMeta, 'orchestrate' | 'orchestrator'>): boolean {
  return session.orchestrate === true || session.orchestrator === true;
}

/** A user's per-session override of the sidebar's orchestrator label; 'auto' clears it. */
export type OrchestratorLabel = 'auto' | 'on' | 'off';
export type OrchestratorLabelOverride = Exclude<OrchestratorLabel, 'auto'>;

export function isOrchestratorLabel(value: unknown): value is OrchestratorLabel {
  return value === 'auto' || value === 'on' || value === 'off';
}

/** Fails closed: a malformed `local:` id still counts as local so it never falls onto the hosted path. */
export function isLocalModel(id: string): boolean {
  return id.startsWith('local:');
}

/**
 * Whether a turn on this model is sent any tools. A device-local model needs its catalog entry
 * to know; a hosted one is assumed able unless the catalog says otherwise. Main decides the
 * turn's tools by this, and the renderer hides controls that only work through them.
 */
export function modelSupportsTools(
  modelId: string,
  option: Pick<ChatModelOption, 'supportsTools'> | undefined
): boolean {
  return option?.supportsTools !== false && (!isLocalModel(modelId) || !!option);
}

export function isLocalBackend(model: { backend?: string }): boolean {
  return model.backend === 'ollama' || model.backend?.startsWith('local-') === true;
}

export function localBackend(runtimeId: string): string {
  return `local-${runtimeId}`;
}

/** The engine a turn on `model` runs on, or undefined for a hosted model, whose engine is its catalog provider. */
export function sessionEngineOf(model: string): string | undefined {
  const runtimeId = parseLocalModelId(model)?.runtimeId;
  return runtimeId ? localBackend(runtimeId) : undefined;
}

/**
 * Held by a device-local conversation with no model to pick. Malformed on purpose: `isLocalModel`
 * is true so it never goes hosted, `parseLocalModelId` is null so it names no model.
 */
export const NO_LOCAL_MODEL = 'local:';

/** The listed entry for a saved model id, including an id saved on one of its aliases. */
export function findModelOption<T extends { id: string; aliasIds?: readonly string[] }>(
  models: readonly T[] | undefined,
  id: string | null | undefined
): T | undefined {
  if (!models || !id) return undefined;
  return models.find(model => model.id === id) ?? models.find(model => model.aliasIds?.includes(id));
}

/**
 * The device-local model a conversation moves to: the remembered pick if listed, else the first ready one. A
 * remembered pick on a server still listing is kept; the fallback never lands on such a model unasked.
 */
export function pickLocalModel(
  models: readonly { id: string; aliasIds?: readonly string[]; unavailable?: string; pending?: boolean }[],
  remembered?: string | null
): string | null {
  const usable = models.filter(model => !model.unavailable);
  const remembers = models.filter(model => !model.unavailable || model.pending);
  if (remembered && findModelOption(remembers, remembered)) return remembered;
  return usable[0]?.id ?? null;
}

/**
 * One model this deployment offers, as the picker renders it.
 *
 * Sourced from `GET /api/models`, which builds the list from the calling account's effective
 * provider keys - so this is genuinely per-deployment and per-account, and the desktop client
 * never ships a list of its own.
 */
export interface ChatModelOption {
  id: string;
  name: string;
  /** Provider serving it ("anthropic", "ollama", ...). Shown as a secondary label. */
  backend?: string;
  /** Release day as YYYY-MM-DD, from the server's catalog. Absent for local and saved-server models. */
  releaseDate?: string;
  contextWindow?: number;
  /**
   * The most output tokens this model can produce in one reply, sent as `max_tokens` on every
   * turn. Without it the server falls back to 4096 for a model that does not reason, which a
   * single file write outgrows.
   */
  maxOutputTokens?: number;
  /**
   * Whether this model accepts images. Absent means the server said nothing, which is NOT the
   * same as "no": the catalog only carries the flag for backends that report it, so an attached
   * image is refused on an explicit `false` and allowed through on silence.
   */
  supportsVision?: boolean;
  /**
   * Whether a reasoning effort may be sent with this model. Decided by the adapter's own list
   * rather than by the server's catalog, so it is always stated - unlike `supportsVision`, an
   * absent flag here only means the model was not in a list that had loaded.
   */
  supportsReasoningEffort?: boolean;
  /** A direct-Anthropic model the server will cache for an hour on request (supportsOneHourPromptCache). */
  supportsOneHourCache?: boolean;
  /**
   * A local model that can think. Its server takes no effort, only thinking on or off, so the
   * effort picker becomes that switch, stored as `default` (on) and THINKING_OFF_SETTING (off);
   * see thinkingSwitchedOff.
   */
  thinkingToggle?: boolean;
  /** A model whose template always thinks, so Off is unavailable; set with or without `thinkingToggle`. */
  thinkingAlwaysOn?: boolean;
  /**
   * A `thinkingToggle` model a stored `minimal` leaves thinking: a saved OpenAI-compatible server's,
   * where that was an effort the server ignored before the switch existed.
   */
  minimalThinks?: true;
  /** Local models can remain useful without tool-call support. */
  supportsTools?: boolean;
  /** A saved model server's model, grouped under it in the picker. Absent for hosted models and this computer's. */
  server?: { id: string; name: string };
  /** The engine a turn on this row runs on, when the model source that lists it names one. Absent, the id decides (see sessionEngineOf). */
  engine?: string;
  /** A LoRA adapter's base model on the same server, shown with it in the picker. */
  baseModel?: string;
  /** `contextWindow` is set by the server (vLLM --max-model-len), so Desktop cannot grow it to fit its tools. */
  contextFixed?: boolean;
  /** Ids of the other names a server serves this model under; a conversation saved on one resolves here. */
  aliasIds?: string[];
  /** Why it cannot be picked now (its server is down or wants credentials); listed disabled. */
  unavailable?: string;
  /** Set with `unavailable` while its server is still listing models: not picked yet, but not down either. */
  pending?: boolean;
  /** Set with `unavailable` when its server wants credentials: `rejected` when it turned down the ones Desktop sent. */
  wantsCredentials?: 'missing' | 'rejected';
  /** Listed by the server but refused at call time (ModelInfo.disabled); the picker prefers an enabled route of it. */
  disabled?: boolean;
  /** USD per token by context tier, as the server's catalog publishes it. Absent when unpriced. */
  pricing?: Record<number, { input: number; output: number; cache_read?: number; cache_write?: number }>;
  /** The server's time-of-day discount on `pricing` (ModelInfo.offPeak), which then holds the peak rates. */
  offPeak?: OffPeakPricing;
  /** The generation settings this model takes, built in main; see shared/generation.ts. */
  controls?: ModelControls;
  /** An Ollama model's weights blob sha256, from /api/show; ties a copy under another name to its curated build. */
  modelBlob?: string;
  /** An Ollama model with an ADAPTER layer; it matches no curated build. */
  hasAdapter?: boolean;
  /** An Ollama model's Modelfile PARAMETER lines, from /api/show; a model that sets its own sampling keeps it. */
  modelParameters?: string;
  /** A local model that matches a curated build, on any local server: its family's recommended sampling. */
  catalogSampling?: CatalogSampling;
}

/** The setting a `thinkingToggle` model's "Off" is stored as. */
export const THINKING_OFF_SETTING = 'none' satisfies ReasoningEffortSetting;

/**
 * Whether a stored setting switches a `thinkingToggle` model's thinking off, which a model listing
 * effort levels has no switch for. `minimal` does too unless `minimalThinks`, since Off was stored
 * that way before `none` existed. Every other setting thinks.
 */
export function thinkingSwitchedOff(
  setting: ReasoningEffortSetting | undefined,
  option: Pick<ChatModelOption, 'thinkingToggle' | 'minimalThinks' | 'controls'> | undefined
): boolean {
  if (!option?.thinkingToggle || option.controls?.effort) return false;
  return setting === THINKING_OFF_SETTING || (setting === 'minimal' && !option.minimalThinks);
}

/**
 * The answer to `listModels`.
 *
 * `error` set means the list could not be READ (offline, signed out, server error) and says
 * nothing about what the deployment offers. An empty list with no error is the other case: the
 * server answered, and holds no model this client can drive. The picker distinguishes the two,
 * because "try again" is only useful advice for the first.
 */
export interface ChatModelCatalog {
  models: ChatModelOption[];
  error?: string;
}

/**
 * A generation tool the next Chat turn would declare, as `listCreationTools` answers. Derived from
 * the same inputs as the request's tool list (see toolsForRequest), so the blank chat never offers
 * to make something the model will not be given a tool for.
 */
export interface CreationTool {
  name: string;
}

/**
 * Token counts the SERVER reported, never a client-side estimate. `rate` is the one exception,
 * and says so when its timing is this app's own.
 *
 * The completions endpoint reports usage per request, so an agent turn - which makes one
 * request per tool round trip - produces several of these, and the turn's cost is their sum.
 * Absent means the server sent none, which is not the same as zero.
 */
export interface ChatUsage {
  /** Input the provider billed at the full rate; excludes the two cache counts below. */
  inputTokens?: number;
  outputTokens?: number;
  /** Input served from the prompt cache, billed at a fraction of the input rate. */
  cacheReadInputTokens?: number;
  /** Input written to the prompt cache this request, billed above the input rate. */
  cacheCreationInputTokens?: number;
  /** Thinking tokens the server reported; part of outputTokens, not on top of it. */
  reasoningTokens?: number;
  /**
   * Of inputTokens, what a self-hosted server served from its prompt cache, from the usage details.
   * Unset where llama-server's timings already put it in `rate.cachedPromptTokens`.
   */
  cachedPromptTokens?: number;
  /** Credits the server charged for these requests. */
  creditsUsed?: number;
  usdCost?: number;
  /** Generation speed, from self-hosted model servers only; see ChatTokenRate. */
  rate?: ChatTokenRate;
}

/**
 * How fast a self-hosted model server ran these requests, as token counts paired with the time
 * they took, so requests sum and the rate is always tokens over time. Each pair is present only
 * when the server reported it.
 */
export interface ChatTokenRate {
  /** Generated tokens timed by `evalMs`. */
  evalTokens: number;
  evalMs: number;
  promptTokens?: number;
  promptMs?: number;
  /** Time spent loading the model into memory before the request ran. */
  loadMs?: number;
  /** True where the server reports its load (Ollama): no loadMs is none. False for llama-server, which never does. */
  loadReported?: boolean;
  /** Prompt tokens the server reused from its cache instead of evaluating; not part of `promptTokens`. */
  cachedPromptTokens?: number;
  /** Speculative decoding: tokens the draft proposed and how many the model accepted. */
  draftTokens?: number;
  draftAccepted?: number;
  /** Timed by this app from the first streamed token to the last, because the server reported no timings. */
  estimated?: boolean;
  /** Output tokens an estimate left out of `evalTokens` on purpose: the first read's, whose time is the prompt's. */
  untimedTokens?: number;
}

/** A model load or server wait at least this long is named apart from the reply's own time, in ms. */
export const REPLY_STATS_SIGNIFICANT_WAIT_MS = 1000;

/** A ChatReplyStats figure that is an estimate rather than a measurement or a server's report. */
export type ChatReplyStatsEstimate = 'reasoningMs' | 'reasoningTokens';

/**
 * One reply's timing, measured by this app on every backend, in ms. Kept on the message rather
 * than its rounds, because a plain reply stores no rounds.
 */
export interface ChatReplyStats {
  /**
   * Wall time from the reply's first request to its end, tools and approval waits included; on a
   * continued reply, the pause before Continue is left out.
   */
  totalMs: number;
  /** Waiting on the model, summed over the reply's requests. */
  modelMs: number;
  /** Running tools between requests, approval waits included. */
  toolMs: number;
  /** Of modelMs, each request's model load the server reported, where at least REPLY_STATS_SIGNIFICANT_WAIT_MS; left out of the displayed total. */
  loadMs?: number;
  /** Of firstTokenMs, the reported load of the request it was measured on. */
  firstTokenLoadMs?: number;
  /** Of modelMs, each request's wait derived from llama-server timings (load, queue or connection), where long enough; see roundLoad. Kept in the total. */
  waitMs?: number;
  /** Of firstTokenMs, the derived wait of the request it was measured on. */
  firstTokenWaitMs?: number;
  /**
   * Of modelMs, from each request's first delta to its end: generation, with load, queueing and
   * prompt processing left out. The thinking share's time base.
   */
  outputMs?: number;
  /** From the first request that streamed anything to its first delta. */
  firstTokenMs?: number;
  /** Thinking, summed over the requests that thought. */
  reasoningMs?: number;
  /** Thinking tokens: the server's count, else on a self-hosted model the readable thinking frames. */
  reasoningTokens?: number;
  /**
   * A hosted reply's output tokens over the time spent generating them, summed over the requests
   * where that time can be told apart from latency; see roundGeneration. A self-hosted reply's speed
   * is its usage's rate. `outputTokens` is the output of the reply's own requests, which leaves out
   * sub-agents' that its usage includes.
   */
  generation?: { tokens: number; ms: number; untimedTokens?: number; outputTokens?: number };
  /** The figures above that are estimates; the thread marks them approximate. */
  derived?: ChatReplyStatsEstimate[];
}

/**
 * Chat is the default and is every conversation this client had before modes existed; Code
 * adds project grounding on top of it.
 *
 * Chat and Code are deliberately NOT a tool switch. Both carry the same tools - the difference is
 * that a Code session knows which directory it is about, so its tools run there and its
 * conversations group under that project in the sidebar.
 *
 * Studio is the one mode that IS a tool switch: the Studio place's own conversation, offered only
 * the generation tools, with no folder to run anything in. It is never listed in the Chat or Code
 * sidebar. See tools/registry.ts toolsForRequest.
 */
export type ChatSessionMode = 'chat' | 'code' | 'studio';

/**
 * The step that raised an approval card, one chip each: the always-ask list and irreversible calls
 * (`floor`), a rule of the user's (`ask-rule`), a repeated call (`loop`), a run outside the sandbox
 * (`escape`) and a signed-in site (`identity`) in Approve for me. The first three are steps of the
 * kernel (main/chat/permissions/decide.ts DecisionStep), the last two its effects settled at the
 * `mode` step; permissions/approvalWhy.ts checks the values against both.
 */
export type ChatApprovalWhyBy = 'floor' | 'ask-rule' | 'loop' | 'escape' | 'identity';

/**
 * How much the user has agreed to be asked before a tool that runs code or changes a file
 * goes ahead.
 *
 * Deliberately NOT ChatSessionMode, which says what a conversation is FOR. This says what it
 * may do without stopping.
 *
 *  - 'ask'  every gated tool asks. The behaviour this client had before modes existed.
 *  - 'auto' everything runs unasked except a call with a named reason to stop: a shell
 *           command that writes outside the granted folders, a read of a `.env` file, a
 *           command that writes permission settings, or the same call a third time in a row.
 *           Commands that cannot be parsed or fully followed also ask; explicit user rules still apply.
 *  - 'full' commands run as the user without OS confinement. Opaque commands, protected paths,
 *           irreversible actions and opening a signed-in site still ask. Chosen per conversation,
 *           never inherited by a spawned one, and reset to 'ask' on relaunch.
 *
 * Changed by the user in the renderer, and by the loop runner for the session it starts (reset to
 * 'ask' when the run ends). No tool, no MCP server and no model output can raise it; see
 * ChatService.setApprovalMode and HostContext.
 */
export type ChatApprovalMode = 'ask' | 'auto' | 'full';

/** The Settings switch for running shell commands in the sandbox; `available` is false where neither Seatbelt (macOS) nor bubblewrap (Linux) works. */
export interface ShellSandboxSetting {
  enabled: boolean;
  /** False until the user chooses; then Approve for me turns the sandbox on and other modes leave it off. */
  explicit: boolean;
  available: boolean;
}

export type SandboxNetworkListScope = 'user' | 'project';

/** The Settings > Sandbox network section: the shipped defaults (read-only) and the user's additions. */
export interface SandboxNetworkSettings {
  /** The `sandboxNetwork` preference: the user's choice, else on in prerelease builds and off on stable. */
  enabled: boolean;
  explicit: boolean;
  defaults: string[];
  /** Hosts added for every project. */
  user: string[];
  /** Hosts added for one project, keyed by its path. */
  projects: { project: string; hosts: string[] }[];
}

/**
 * What a Code session is grounded in, once the user has chosen it.
 *
 * `workingDirectory` is the one field the tools read, and it is stored rather than recomputed
 * because resolving it can CREATE a worktree: recomputing on every turn would either repeat
 * that work or silently move a conversation to a different checkout halfway through.
 */
export interface ChatProject {
  /** Absolute path the user picked. Also the grouping identity in the sidebar. */
  directory: string;
  /** Basename of `directory`, for the group header. */
  name: string;
  /**
   * The branch the user picked. With `workspace` on it is the BASE the session's own branch is
   * cut from, not the branch anything checks out; with it off nothing checks out at all.
   */
  branch: string;
  /**
   * True when the session is to run in its own git worktree cut from `branch`.
   *
   * The choice, not the fact: the worktree is made on the session's first turn, so between
   * ticking the box and sending a message this is on while `workingDirectory` is still
   * `directory`. That pending state is what `workspaceBranch` being absent means, and it is
   * how a user who changes their mind about the base costs nothing.
   */
  workspace: boolean;
  /**
   * The branch the app cut for this session's worktree, once it has one.
   *
   * Recorded rather than re-derived because deriving it again would cut a SECOND branch: the
   * name carries a random suffix, so nothing about the session reproduces it. Handing it back
   * to resolveWorkspace is what makes a restart, or any re-read of the project, land in the
   * worktree this session already has.
   *
   * Absent with `workspace` off, on a session whose first turn has not run yet, and on sessions
   * stored before the app cut branches of its own.
   */
  workspaceBranch?: string;
  /**
   * Where this session's tools actually run: the worktree once `workspace` has been acted on,
   * and `directory` both when the toggle is off and before the first turn has made one. Always
   * granted to the tools for this session.
   */
  workingDirectory: string;
  /** Extra folders granted to this session alone, on top of `workingDirectory`. */
  contextDirectories: string[];
}

/**
 * Whether the next turn has to cut this session's worktree first. Shared so the renderer's
 * "preparing worktree" line and ChatService.ensureWorkspace can never disagree about which
 * turn that is.
 */
export function awaitsWorktree(project: ChatProject | undefined): boolean {
  return !!project?.workspace && project.workingDirectory === project.directory;
}

/**
 * Where a session came from, when it was not the user who started it.
 *
 * Absent means a person created it, which is also what `depth: 0` would mean - the distinction
 * matters because the spawn caps count agent-created sessions only, and a user is not rationed.
 *
 * `depth` is stored rather than walked back up the chain at spawn time: a parent can be deleted
 * while its child is still running, and a cap that stops being enforceable because a row was
 * removed from the sidebar is not a cap.
 */
export interface ChatSessionOrigin {
  parentSessionId: string;
  /** 1 for a session spawned by one the user made. Capped - see MAX_SPAWN_DEPTH in main. */
  depth: number;
  /** The prompt it was started with, so the row can say what it was sent off to do. */
  seedPrompt: string;
  /**
   * 'side-chat' for a child the user branched off a highlight (ChatService.startSideChat). It
   * nests under its parent like a spawn but is not an agent; see isAgentSession.
   */
  kind?: 'side-chat';
}

export interface ChatSessionMeta {
  /** The runtime engine of the session's last turn (see sessionEngineOf). Unset for hosted models and older sessions, so debug info falls back to the model's provider. */
  engine?: string;
  orchestrationPolicy?: RootPolicy;
  workerSelection?: ModelSelection;
  workerTask?: WorkerTask;
  id: string;
  /**
   * What the sidebar row says. Provisionally a truncation of the first prompt, replaced moments
   * later by a generated name unless `titleLocked` says otherwise.
   */
  title: string;
  /**
   * Set once somebody named this conversation on purpose - the user renaming it, or the agent
   * naming a session it spawned. It exists to be read by the title generator, which never
   * overwrites a title it did not put there; nothing in the renderer draws it.
   */
  titleLocked?: boolean;
  /**
   * Who put a locked title there: 'user' for a hand rename, 'agent' for session_rename. Absent on
   * a title locked at creation (a spawn naming its child) and on files written before this field
   * existed; see agentMayRetitle in SessionStore for how each case is read.
   */
  titleSource?: 'user' | 'agent';
  model: string;
  createdAt: string;
  updatedAt: string;
  mode: ChatSessionMode;
  /**
   * Per conversation, not app-wide: the risk of running unattended is a property of what this
   * thread is pointed at, and one runaway conversation must not loosen the next. Always on
   * screen in the composer pill, so it is never a setting the user has forgotten they set.
   */
  approvalMode: ChatApprovalMode;
  /**
   * The mode a loop run gave this session, while that run's mode is still in place. The store clears it when the
   * user picks a mode or the run resets it, and reads the session back as 'ask' in a later launch, so a mode the
   * runner set cannot outlive the run, including after a crash. Not part of the summary.
   */
  loopRunApprovalMode?: ChatApprovalMode;
  /**
   * Per conversation for the same reason `model` is: comparing a cheap fast answer against a
   * careful one is a thing to do WITHIN one app, and reopening a thread should resume the
   * effort it was held at rather than whatever the last conversation was set to.
   *
   * Only a level the model's `controls.effort` lists is actually sent. For a model with
   * `thinkingToggle`, it turns thinking off or on instead; see thinkingSwitchedOff. Otherwise
   * this is inert.
   */
  reasoningEffort: ReasoningEffortSetting;
  /**
   * How long the server's prompt cache for this conversation lives between requests. Absent on
   * conversations from before the choice existed, which run at '5m'. Sent only to a model that
   * takes the 1-hour TTL; see `ChatModelOption.supportsOneHourCache`.
   */
  promptCacheTtl?: PromptCacheTtl;
  /**
   * Overrides of the model's sampling and output defaults, absent until one is set. Kept across
   * a model switch; each turn sends only what the current model's `controls` list. Titles,
   * suggestions and compaction never carry them.
   */
  generation?: GenerationSettings;
  /**
   * Set on Code sessions that have been pointed at a directory. Absent on a Chat session, and
   * on a Code session nobody has chosen a folder for yet - which is a usable state, not a
   * broken one, and the only thing it cannot do is run a turn.
   */
  project?: ChatProject;
  /**
   * Folders the user granted this conversation alone from a `request_directory` card, for a
   * session with no project to hold them as `contextDirectories`. Never global: the AccessStore
   * is widened only from the sidebar's own picker.
   */
  grantedDirectories?: string[];
  /** Pinned to the top of the sidebar, above both the groups and the loose conversations. */
  pinned?: boolean;
  /**
   * The user turned on Orchestrate: the model is steered to split work across agents, and the
   * agents it asks for start without a card, the switch being the approval. Never inherited by
   * a session it spawns. Unlike 'full' approval it survives relaunches, until the user turns it off.
   */
  orchestrate?: boolean;
  /**
   * The user made this session an orchestrator: set with `orchestrate` and cleared only when they
   * turn it off, so it outlives both the launch and the agents. Read it through isOrchestratorSession.
   */
  orchestrator?: boolean;
  /**
   * The user's override of the sidebar's orchestrator label (orchestratorLabels): 'on' or 'off' wins
   * over the automatic rule, absent follows it. Display only: it never turns Orchestrate on or off.
   */
  orchestratorLabel?: OrchestratorLabelOverride;
  /** Set when the agent spawned this session rather than the user starting it. */
  origin?: ChatSessionOrigin;
  /** Set on a session imported from Claude; see ChatImportOrigin. */
  importOrigin?: ChatImportOrigin;
  /**
   * Out of the way but not gone: archived sessions drop into their own collapsed section at the
   * bottom of the sidebar instead of sitting among the live ones. Reversible from the same menu,
   * which is what separates it from delete.
   */
  archived?: boolean;
  /** Explicit consent to copy the pages this session visits into the rebuildable local index. */
  historyEnabled?: boolean;
  /**
   * A Chat session started as temporary: it is never listed, synced with the web or indexed, and is
   * deleted once the user leaves it (and on the next launch or quit). Write-once, at creation.
   */
  temporary?: true;
  /**
   * The Studio production this session directs (the Direct button). Every turn offers the production tools and
   * carries the director context, as a web notebook with productionCompositionId does. Write-once, at creation.
   */
  productionId?: string;
}

/** A session without its messages - what the sidebar needs, so a long thread is not loaded to list it. */
/**
 * Long enough to tell two threads apart in the sidebar, short enough not to wrap. SessionStore's
 * deriveTitle ellipsizes past it; the rename inputs cap at it, so a typed name is kept as typed.
 */
export const SESSION_TITLE_MAX_LENGTH = 60;

/** A typed name the way SessionStore will store it, so an optimistic title matches the saved one. */
export function normalizeSessionTitle(text: string): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, SESSION_TITLE_MAX_LENGTH);
}

export interface ChatSessionSummary extends ChatSessionMeta {
  /**
   * The host the renderer listed this session from. Stamped by the client when a row arrives
   * (renderer/src/host/sessionDirectory.ts); a host never sends it. Absent means the local host.
   */
  hostId?: string;
  studioWorkspaceId?: string;
  studioRootSessionId?: string;
  messageCount: number;
  /** The model the last assistant reply ran on; absent when it has none. It differs from `model` after a switch or a resume. */
  lastModel?: string;
  /** How the last assistant turn ended; absent when the session has no assistant message. */
  lastOutcome?: ChildOutcome;
  /** One-line excerpt of the last assistant message; absent when it has no text. */
  lastSnippet?: string;
  /** Sum of usage.usdCost over all messages; absent when none reported it. */
  totalUsdCost?: number;
  /** Sum of usage.creditsUsed over all messages; absent when none reported it. */
  totalCredits?: number;
  /** Issue and PR refs the transcript mentions, first seen first; absent when none. See githubRefs.ts. */
  githubRefs?: GithubRef[];
  /** Progress of the thread's latest plan; absent when it has none. See todos.ts. */
  plan?: PlanProgress;
}

export interface ChatSession extends ChatSessionMeta {
  messages: ChatMessage[];
  /** Local family ownership, independent of the server notebook identity. */
  studioWorkspaceId?: string;
  studioRootSessionId?: string;
  /**
   * Tasks the model suggested handing to a new session; see ChatSpawnSuggestion. Kept off
   * ChatSessionSummary so the sidebar listing never carries them.
   */
  spawnSuggestions?: ChatSpawnSuggestion[];
  /**
   * The reply streaming into this conversation right now, and when its turn started. Never
   * stored: ChatService.getSession adds it, so a window joining mid-turn can show the turn's
   * status line with a true elapsed time rather than none at all.
   */
  replyInFlight?: { messageId: string; startedAt: number };
  /** The worktree being cut right now, added the same way; see the 'workspace' stream event. */
  preparingWorkspace?: WorkspacePreparation;
  /**
   * The last stream event this read already reflects, added by ChatService.getSession. A client
   * applies only events with a higher `seq` on top of it, so none is lost or applied twice.
   */
  eventCursor?: EventCursor;
}

/** The formats a conversation can be exported as, in the order the Export menu lists them. */
export const CHAT_SESSION_EXPORT_FORMATS = ['docx', 'html', 'md', 'txt', 'json'] as const;
export type ChatSessionExportFormat = (typeof CHAT_SESSION_EXPORT_FORMATS)[number];

/** The name of each format in the Export menu. */
export const CHAT_SESSION_EXPORT_FORMAT_LABELS: Record<ChatSessionExportFormat, string> = {
  docx: 'Word',
  html: 'HTML',
  md: 'Markdown',
  txt: 'Plain text',
  json: 'JSON',
};

/** The format as it reads mid-sentence, as in the failure message. */
export const CHAT_SESSION_EXPORT_FORMAT_NOUNS: Record<ChatSessionExportFormat, string> = {
  ...CHAT_SESSION_EXPORT_FORMAT_LABELS,
  txt: 'plain text',
};

/** What exporting a conversation did; `saved` is false when the user dismissed the save dialog. */
export interface ChatSessionExportResult {
  saved: boolean;
  path?: string;
  /** Items left out of a local data export. */
  warnings?: string[];
}

/** The formats one assistant reply can be exported as; the save dialog lists them in this order. */
export type ChatReplyExportFormat = 'md' | 'docx';

/** What exporting one reply did; `failed` names the format when conversion or the write threw. */
export interface ChatReplyExportResult {
  saved: boolean;
  path?: string;
  failed?: ChatReplyExportFormat;
}

/** A worktree being cut ahead of a session's first turn. `since` is epoch ms. */
export interface WorkspacePreparation {
  since: number;
  base: string;
  /** The session's own branch, once it has been chosen. */
  branch?: string;
}

/**
 * Reply progress, pushed main -> renderer. Every event carries both ids so a renderer showing
 * one session can drop events belonging to another that is still streaming in the background.
 *
 * Exactly one terminal event ('done' | 'error') follows a 'start'. A stopped reply is a 'done'
 * with `stopReason: 'aborted'` and whatever text had arrived, not an error - the partial reply
 * is kept, matching what the user saw on screen when they pressed stop.
 *
 * The two 'background-*' events and 'message' are the exception to all of that: a background
 * process outlives the turn that started it and a spawned session reports back long after, so
 * they keep arriving with no reply in flight and carry no `messageId`. A consumer that only cares about replies must ignore them explicitly rather
 * than treating an unrecognised event as terminal.
 *
 * 'usage' is non-terminal too: several arrive during one reply, each carrying the running total.
 */
/**
 * What the model is doing in the round in flight, as far as its stream shows.
 *
 * `waiting` is a request out and nothing back: a reasoning model that hides its reasoning (GPT)
 * spends its whole think here. `thinking` includes a thinking block whose text the provider
 * omits, which no `reasoning` event ever shows. `writing-tool` is a call the model has opened but
 * not finished - the arguments of a large call (a whole file, a long command) take tens of
 * seconds to write. A tool actually running is not a phase; ChatToolCall.status says that.
 */
export type ModelPhase =
  { kind: 'waiting' } | { kind: 'thinking' } | { kind: 'responding' } | { kind: 'writing-tool'; name: string };

/** A newer context notice of the same kind replaces the older one for a conversation. */
export const CONTEXT_NOTICE_KINDS = ['context-size', 'no-tools', 'run-budget'] as const;
export type ContextNoticeKind = (typeof CONTEXT_NOTICE_KINDS)[number];

/**
 * The kinds that are state rather than a turn's passing message: the host withdraws them with
 * context-notice-cleared and returns those in force from session/get (ContextNotices).
 */
export const HELD_CONTEXT_NOTICE_KINDS: readonly ContextNoticeKind[] = ['run-budget'];

/** A held context notice still in force for a session. */
export type ActiveContextNotice = { kind: ContextNoticeKind; message: string };

/**
 * Where a client stands in one session's event stream. `epoch` names the host process lifetime
 * that numbered the events, so a cursor from before a restart is recognisably stale; `seq` is
 * the last event the client has. See main/chat/SessionEventLog.ts.
 */
export type EventCursor = { epoch: string; seq: number };

/**
 * A stream event as it leaves the host: `seq` numbers it within its session (SessionEventLog).
 * Optional only so an event can be built before it is stamped.
 */
export type ChatStreamEvent = ChatStreamEventBody & { seq?: number };

type ChatStreamEventBody =
  | {
      type: 'start';
      sessionId: string;
      messageId: string;
      /**
       * What the reply had already used before the run this event opens, when it resumes one.
       * Absent on a fresh reply. A resumed run's later `usage` totals carry the earlier part
       * inside them, so a consumer that already reported that part reads it from here rather
       * than keeping a total of its own.
       */
      baseUsage?: ChatUsage;
      /** The model this run answers on, so a live reply records it before `done`; see ChatMessage.model. */
      model?: string;
    }
  | { type: 'delta'; sessionId: string; messageId: string; text: string }
  | { type: 'tool-start'; sessionId: string; messageId: string; call: ChatToolCall }
  | { type: 'tool-end'; sessionId: string; messageId: string; call: ChatToolCall }
  | { type: 'tool-progress'; sessionId: string; messageId: string; callId: string; text: string }
  /** What the model is doing in the round in flight; sent on change only. Status, never stored. */
  | { type: 'phase'; sessionId: string; messageId: string; phase: ModelPhase }
  /** Readable reasoning, streamed ahead of the round's prose; see ChatReplyRound.reasoning. */
  | { type: 'reasoning'; sessionId: string; messageId: string; text: string }
  /**
   * The turn's cost so far, emitted after each tool round trip completes and once more with
   * the reply. `usage` is the running total of what the server reported, so a consumer shows a
   * real number from the first round trip on rather than waiting for 'done' - or estimating.
   */
  | { type: 'usage'; sessionId: string; messageId: string; usage: ChatUsage }
  | {
      type: 'done';
      sessionId: string;
      messageId: string;
      content: string;
      /** The model the reply ran on, which can differ from the session's selected model; see ChatMessage.model. */
      model?: string;
      stopReason?: string;
      /** See ChatMessage.contextLimitModel. */
      contextLimitModel?: string | null;
      usage?: ChatUsage;
      contextSnapshot?: import('./contextBreakdown').ContextSnapshot;
      toolCalls?: ChatToolCall[];
      /** The reply's round structure; see ChatMessage.rounds. Absent when no tool ever ran. */
      rounds?: ChatReplyRound[];
      /** `content` has had their markup removed, so these ride with it rather than following it. */
      artifacts?: ChatArtifact[];
      promptCache?: ChatPromptCacheStamp;
      /** See ChatMessage.questComplete. */
      questComplete?: true;
      stats?: ChatReplyStats;
    }
  | {
      type: 'error';
      sessionId: string;
      messageId: string;
      message: string;
      /** The model the failed reply ran on, as `done` carries it. */
      model?: string;
      stopReason?: string;
      /** The server's machine-readable refusal classifier, when the failed request carried one. */
      errorCode?: string;
      contextSnapshot?: import('./contextBreakdown').ContextSnapshot;
      /** What was measured before it failed; absent when the reply was already stored whole. */
      stats?: ChatReplyStats;
    }
  | {
      type: 'background-output';
      sessionId: string;
      processId: string;
      stream: 'stdout' | 'stderr';
      text: string;
    }
  | { type: 'background-status'; sessionId: string; process: BackgroundProcessInfo }
  /** A video job changed. Like the background events it outlives its turn and has no `messageId`. */
  | { type: 'video-job'; sessionId: string; job: ChatVideoJob }
  /**
   * A whole message appeared in a conversation without anyone typing it: today only a spawned
   * session reporting back to the one that started it.
   *
   * Non-terminal, and it carries no `messageId` of a reply in flight - it is not part of one.
   * It exists because the thread is otherwise built entirely from a reply being streamed, so a
   * parent sitting open would not show the report until it was reloaded.
   */
  | { type: 'message'; sessionId: string; message: ChatMessage }
  /**
   * A turn is summarising the conversation before it goes out, because the context passed its
   * limit (ChatService.autoCompact). `running: false` ends it either way; `error` says the
   * summary failed, so the turn went out with the conversation as it was.
   */
  | { type: 'auto-compact'; sessionId: string; running: boolean; error?: string }
  /** A local model's prompt overflowed its context, so the oldest `dropped` messages were left out. */
  | { type: 'context-trimmed'; sessionId: string; dropped: number }
  /** Auto changed a local model's context mid-turn in a way that affects its replies (slower, or smaller). */
  | { type: 'context-notice'; sessionId: string; message: string; kind?: ContextNoticeKind }
  /** Withdraws the notice of `kind` that no longer holds, such as a budget warning after a raise. */
  | { type: 'context-notice-cleared'; sessionId: string; kind: ContextNoticeKind }
  /**
   * A first turn is cutting the session's worktree before it goes out
   * (ChatService.ensureWorkspace). `branch` arrives once it has been chosen; `running: false`
   * ends it whether or not the worktree was made - a failure reaches the sender as the turn's
   * refusal.
   */
  | { type: 'workspace'; sessionId: string; running: boolean; base: string; branch?: string }
  /**
   * A session started from this one (a card or session_spawn) could not prepare its worktree
   * or first turn. Empty sessions are removed; accepted input keeps its session for retry.
   * The parent's transcript gets a report too; `title` identifies the failed session.
   */
  | { type: 'spawn-failed'; sessionId: string; title: string; message: string }
  /** The conversation's spawn suggestions changed; carries the whole list. No reply in flight. */
  | { type: 'spawn-suggestions'; sessionId: string; suggestions: ChatSpawnSuggestion[] }
  /** Messages from other conversations waiting for this one's user; carries the whole list. */
  | { type: 'held-relays'; sessionId: string; held: ChatHeldRelay[] }
  /** A synced send's attachment moved through its upload to the web chat, ahead of the turn's 'start'. */
  | { type: 'web-upload'; sessionId: string; attachmentId: string; state: WebUploadProgress };

/**
 * Where one attachment of a synced send stands on its way to the web chat's files. No failed state:
 * a refused upload refuses the send, whose tile is discarded and whose files go back to the composer.
 */
export type WebUploadProgress = 'uploading' | 'scanning' | 'sent';

/**
 * What a session is doing, as the sidebar draws it.
 *
 * 'needs-action' outranks 'processing' whenever both are true, which they are for the whole
 * time a tool sits at the approval gate: the turn is still open, but the model is not what is
 * holding it up - the user is, and they may well be looking at a different conversation.
 */
export type ChatSessionStatus = 'processing' | 'needs-action' | 'done';

/**
 * One session's status changing, pushed main -> renderer.
 *
 * Deliberately NOT a member of ChatStreamEvent. That union is per-reply progress aimed at the
 * open conversation; this is per-session lifecycle for every conversation at once, including
 * ones with no reply in flight and no window showing them. Keeping them apart means neither
 * consumer has to filter the other's traffic, and it lets the snapshot channel that seeds this
 * one carry the same payload shape.
 */
export interface ChatSessionStatusEvent {
  sessionId: string;
  status: ChatSessionStatus;
  /** Attention for a finished reply, not a turn waiting on an answer. */
  unreadReply?: boolean;
  /** A 'processing' session that is still being prepared, not yet replying: the step it is on. */
  preparing?: SessionSetupStep;
  /**
   * Background commands the agent started that are still running and will wake it when they end.
   * Absent when there are none. A 'done' session can still be waiting on them, which holds an
   * unread reply back from 'needs-action' until they end.
   */
  background?: SessionBackgroundJobs;
  /**
   * Turns this session has finished since the host started, rising by one per turn whatever its
   * outcome. Absent before the first. A client reacts to it rising rather than to `status`
   * moving, which a queued run of turns can skip and a missed push can hide. A host restart starts
   * it again from zero.
   */
  settledTurns?: number;
}

/** A session's running wake-on-exit background commands, as the Tavern shows them. */
export interface SessionBackgroundJobs {
  running: number;
  /** The newest one's command, cut short for a bubble. */
  label: string;
}

export const BACKGROUND_LABEL_MAX = 40;

/** One line of a background command for a bubble: whitespace collapsed, cut with a trailing '...'. */
export function backgroundJobLabel(command: string): string {
  const collapsed = command.replace(/\s+/g, ' ').trim();
  if (collapsed.length <= BACKGROUND_LABEL_MAX) return collapsed;
  return `${collapsed.slice(0, BACKGROUND_LABEL_MAX - 3)}...`;
}

/**
 * What a session is doing before a reply streams: cutting its worktree or starting the turn itself
 * (before the first reply), or uploading a synced web chat's attachments (before any turn that has
 * files). A worktree's dependency install is not a step: it runs alongside the first turn.
 */
export type SessionSetupStep = 'worktree' | 'starting' | 'uploading';

export const SESSION_SETUP_LABEL: Record<SessionSetupStep, string> = {
  worktree: 'Creating worktree',
  starting: 'Starting up',
  uploading: 'Uploading files',
};

export interface SendMessageRequest {
  sessionId: string;
  text: string;
  /** Descriptors returned by `addAttachments`; their bytes are already on disk. */
  attachments?: ChatAttachment[];
  /**
   * App-written context for this turn only, sent to the model and never drawn (ChatMessage.notes);
   * e.g. the part a point-and-edit request in the 3D pane is about.
   */
  notes?: string[];
  /**
   * What the person typed in the composer, without any quote above it. Sent only where a person typed the
   * text and pressed send; absent, the stored message counts as nothing the person typed (a named signed-in
   * site is read from it). Never set by app-written prompts, replays, edits or regenerates.
   */
  typedText?: string;
}

/**
 * What the user typed while a reply was still running, waiting to become the next turn.
 *
 * There is at most one per session: sending again while something is already pending appends
 * to it, so the whole wait produces a single next turn rather than a line of them.
 *
 * Queued messages live in the MAIN process, keyed by session, and are never persisted. That
 * lifetime is chosen rather than defaulted: one is only ever meaningful for as long as the
 * turn it was queued behind is still open, and a reply is anchored to an in-memory
 * AbortController - so after a restart there is no turn left for a queued message to follow,
 * and anything that survived would fire against a conversation the user last saw hours ago.
 * Main is still the owner rather than the renderer, because main streams replies for sessions
 * no window has open (see useConversation) and a queue in renderer state would die on a
 * session switch while the turn it belongs to carried on.
 */
export interface ChatQueuedMessage {
  id: string;
  sessionId: string;
  text: string;
  /** App-written reminders that belong only to the user message this entry becomes. */
  notes?: string[];
  /** Descriptors whose bytes are already on disk; they are held back from pruning while queued. */
  attachments?: ChatAttachment[];
  queuedAt: string;
  /**
   * The text of each send merged into this entry, in order, when there is more than one. Display
   * only: `text` is still what is sent. Kept as a list because one send can hold line breaks, so
   * `text` cannot be split back into its sends.
   */
  sends?: string[];
  /** The composer's own words in this entry, when every line of it came from the composer. */
  typedText?: string;
  /**
   * Set when another conversation sent this rather than the user typing it. A relay never
   * merges with what the user is typing and never goes back to their composer; see
   * ChatQueueEvent.returned.
   */
  relay?: ChatRelayOrigin;
  /**
   * Set when the app queued this on its own (auto-fix, a background exit). Like a relay it never merges, never
   * goes back to the composer, and is not offered "send now".
   */
  automatic?: ChatAutomaticOrigin;
}

/**
 * Why a queued message left the queue WITHOUT being sent.
 *
 * Every one of these hands the text back to the composer rather than dropping it - see
 * ChatQueueEvent.returned. 'stopped' is the case the whole design turns on: pressing stop is
 * the user changing their mind about the answer they were queueing against, so firing the
 * queued message into that is the opposite of what they meant.
 */
export type ChatQueueReturnReason =
  /** The user cancelled it from the pending row. */
  | 'cancelled'
  /** The user stopped the reply it was waiting behind. */
  | 'stopped'
  /** That reply ended in an error. */
  | 'failed'
  /** That reply was paused because the session expired. */
  | 'session-expired'
  /** Its turn came and main refused it - signed out, or a model that cannot read its image. */
  | 'refused';

/**
 * One session's queue changing, pushed main -> renderer.
 *
 * Deliberately NOT a member of ChatStreamEvent, for the same reason ChatSessionStatusEvent is
 * not: that union is progress within one reply, and this is per-session state that outlives
 * any single reply and matters for conversations no window is showing.
 *
 * `queued` is always the AUTHORITATIVE list for the session, so a renderer replaces rather
 * than reconciles. `returned` is the separate half: messages that are no longer queued and
 * whose text the composer must take back.
 */
export interface ChatQueueEvent {
  sessionId: string;
  queued: ChatQueuedMessage[];
  /**
   * A queued message that just became a real turn, and the thread message it became.
   *
   * The renderer cannot draw this one itself. A turn it sends by hand is drawn optimistically
   * from the text in its own composer, but a flushed message is appended to the thread by main
   * with no window involved - so without this, the reply would stream in under no visible
   * prompt at all. Emitted BEFORE the reply's 'start', so the prompt lands above it.
   */
  sent?: { queuedId: string; message: ChatMessage };
  /**
   * Messages the user must take back. RELAYS ARE NEVER HERE: another conversation's words
   * belong in this one's transcript, not in the user's composer waiting to be re-sent as
   * though they had written them. Main strands those into the thread instead.
   */
  returned?: {
    messages: ChatQueuedMessage[];
    reason: ChatQueueReturnReason;
    /** The refusal, on 'refused'. Absent on the others, which the reason alone explains. */
    detail?: string;
  };
}

/**
 * `sendMessage` resolves as soon as the turn is accepted, not when the reply finishes - the
 * reply arrives as stream events. A rejection here means the turn never started.
 *
 * `queued: true` is the third outcome: the conversation was already replying, so nothing was
 * sent and the message is waiting. Main decides this, not the renderer - a reply finishing
 * between a renderer-side "is it streaming?" check and the IPC call would otherwise queue a
 * message behind a turn that had already ended, and nothing would ever release it.
 */
export type SendMessageResult =
  | {
      ok: true;
      queued?: false;
      messageId: string;
      /**
       * Set when accepting the turn changed something the user did not ask for - today only
       * a model substitution, when the conversation's saved model is no longer offered by
       * this deployment. Shown once, beside the composer; not an error.
       */
      notice?: string;
    }
  | { ok: true; queued: true; message: ChatQueuedMessage }
  | {
      ok: false;
      error: string;
      /**
       * Continue or Retry refused because a turn is already running or queued, most likely
       * started by the same click on another surface; a card can drop itself rather than alarm.
       */
      busy?: true;
      /**
       * A synced web chat cannot take this turn on the server (see linkedSendBlocker). Nothing
       * was stored; the renderer offers to continue in a local copy instead.
       */
      localCopy?: LocalCopyReason;
    };

/** A synced web chat copied into a new local conversation; the synced one is left as it was. */
export type ContinueAsLocalCopyResult = { ok: true; session: ChatSessionSummary } | { ok: false; error: string };

/**
 * The answer to `/clear` and `/compact`.
 *
 * A refusal is a result rather than a thrown error, for the reason ChatMoveToBackgroundResult
 * is: "this conversation is still replying" is a thing the user asked for and is entitled to
 * read back, not a fault.
 *
 * `ok: true` carries the session as it now stands, so the window that asked draws the boundary
 * without a second read.
 */
export type ContextBoundaryResult =
  | { ok: true; session: ChatSession }
  /** `localCopy`: refused because the session is a synced web chat; see SendMessageResult. */
  | { ok: false; error: string; localCopy?: LocalCopyReason };

/**
 * Folders the tools are allowed to touch.
 *
 * Nothing is readable until the user grants a root. The model drives these tools, so the
 * grant is the only thing standing between a crafted prompt and the rest of the disk -
 * enforcement lives in main (src/main/chat/tools/paths.ts), and this type is only the view
 * of it that the settings UI renders.
 */
export interface ToolAccessState {
  /** Absolute paths, each granting its whole subtree. */
  roots: string[];
}

/** A folder a Code session was recently grounded in, for the folder chip's Recent list. */
export interface RecentFolder {
  /** Absolute and resolved; also what tells two folders with the same `name` apart. */
  path: string;
  name: string;
}

/**
 * What the app learned about a directory the user picked for a project.
 *
 * `isRepository: false` is not an error: the directory is still usable as a project, it just
 * has no branches and no worktree to offer, so the branch chip says so rather than the folder
 * being refused.
 */
export interface ProjectInspection {
  directory: string;
  name: string;
  isRepository: boolean;
  branches: string[];
  currentBranch: string | null;
  /**
   * Branches checked out in a worktree other than `directory`, by name. git lets a branch be
   * checked out in one worktree only, so with the toggle off these cannot be switched to here.
   */
  checkedOutElsewhere?: Record<string, BranchCheckout>;
  /** Set when git could be asked but answered with a failure; the dialog shows it verbatim. */
  error?: string;
  /**
   * Set when the folder cannot ground a session at all, with the reason and what to pick
   * instead. Binding is refused in main as well; this is so the picker can say why without
   * first attempting a move it knows will fail. See git.unusableProjectReason.
   */
  refusal?: string;
}

/**
 * Start a Code session. Every field is optional, because a Code session is allowed to exist
 * with nothing chosen yet - that unbound state is what the chip row above the composer fills
 * in, and it is the reason creating one does not depend on completing a native dialog.
 *
 * An unbound session has NO working directory, so it can run nothing: `send` refuses it and
 * its tools are granted no roots at all. See ChatService.resolveToolScope.
 */
export interface CreateCodeSessionRequest {
  /** Absent leaves the session unbound; the folder chip is then the picker. */
  directory?: string;
  branch?: string;
  workspace?: boolean;
  contextDirectories?: string[];
}

/**
 * `ok: false` carries the reason the session could not be created - almost always a worktree
 * that could not be made. Nothing is stored when it fails, so there is no half-created session
 * to clean up.
 */
export type CreateCodeSessionResult = { ok: true; session: ChatSessionSummary } | { ok: false; error: string };

/**
 * A change to what an EXISTING Code session is grounded in. Every field is optional; an
 * omitted one is left as it is.
 *
 * Separate from CreateCodeSessionRequest because the two are not the same act. Creating binds
 * a fresh conversation to a directory; this one moves a conversation that has already been
 * running commands somewhere - see UpdateProjectResult.busy for what that costs.
 */
export interface UpdateProjectRequest {
  sessionId: string;
  /** A different project root. Changing it invalidates the branch, which the caller re-reads. */
  directory?: string;
  /** With the worktree toggle off this is also checked out in place; see ChatService.checkoutInPlace. */
  branch?: string;
  workspace?: boolean;
}

/**
 * `busy: true` is a refusal on grounds of timing rather than validity: a reply is streaming or
 * a background process is still alive in the CURRENT working directory, and repointing the
 * session would leave that process running in a folder the session no longer claims. The same
 * request succeeds once the session is idle.
 */
export type UpdateProjectResult =
  | { ok: true; session: ChatSessionSummary }
  | {
      ok: false;
      error: string;
      busy?: boolean;
      /**
       * Set when a toggle-off pick names a branch another worktree has checked out. Nothing was
       * switched; the chip row offers to move into that checkout or cut a worktree from it.
       */
      elsewhere?: BranchElsewhere;
    };

/** Where a branch is checked out, when that is not the folder a session asked about. */
export interface BranchCheckout {
  path: string;
  /** Its folder is gone, but git still holds the branch for it until `git worktree prune`. */
  prunable?: boolean;
}

export interface BranchElsewhere extends BranchCheckout {
  branch: string;
}

/**
 * The checkout holding `branch`, if any. An own-key lookup because branch names come from the
 * user's repository, and `constructor` or `__proto__` are names git accepts.
 */
export function branchHolder(
  checkouts: Readonly<Record<string, BranchCheckout>>,
  branch: string
): BranchCheckout | undefined {
  return Object.prototype.hasOwnProperty.call(checkouts, branch) ? checkouts[branch] : undefined;
}

/**
 * Why a spawn was refused, for the message handed back to the MODEL.
 *
 * Distinguished rather than collapsed into one string because the model can act on two of them
 * differently: 'depth' is permanent for this session and it should stop asking, while
 * 'concurrency' clears on its own and waiting is a real option.
 *
 * 'branch' is the user's choice failing rather than the model's: the branch they named for the
 * child's worktree is unusable or already taken. Told apart so the model reports it back rather
 * than retrying, since nothing it can do changes the answer.
 */
export type SpawnRefusal = 'depth' | 'concurrency' | 'no-project' | 'empty-prompt' | 'branch' | 'model-policy';

/**
 * A task the model proposed handing to a new session, waiting on the user.
 *
 * session_spawn in a conversation with a user present records one of these and returns at once,
 * so the turn is never held behind it: the user starts it (with whatever edits they made),
 * dismisses it, or asks the model in chat to revise it. `revision` counts the model's edits, so
 * the card can tell an update from the text it was showing.
 */
export interface ChatSpawnSuggestion {
  id: string;
  title: string;
  prompt: string;
  summary?: string;
  /** What a worktree child is cut from, resolved when the suggestion was made. */
  base: string;
  /** The prefilled branch name for a worktree start. */
  branch: string;
  /** False when the project is not a git repository, so a worktree start cannot work. */
  repository?: boolean;
  status: 'pending' | 'started' | 'dismissed';
  /**
   * `title` was cut from the prompt rather than given, so a start that keeps it leaves the
   * child to be named by the title generator instead of locking in the truncation.
   */
  derivedTitle?: boolean;
  revision: number;
  createdAt: string;
  started?: ChatSpawnSuggestionStart;
  dismissedBy?: 'user' | 'assistant';
  /** A user outcome the model has not been told yet; cleared when the next turn carries it. */
  unreported?: boolean;
  /** Why the automatic start Settings asked for did not happen; the card shows it and waits. */
  autoStartError?: string;
}

/** 'here' runs the task as the user's own next message in the suggesting conversation. */
export type SpawnSuggestionPlacement = 'worktree' | 'local' | 'here';

/**
 * Where a started task goes when nobody picked otherwise: the suggestion card's first choice
 * and a delegated spawn's placement (ChatService.delegatedPlacement), kept as one rule.
 */
export function defaultSpawnPlacement(repository: boolean): 'worktree' | 'local' {
  return repository ? 'worktree' : 'local';
}

interface SpawnSuggestionStartBase {
  title: string;
  /** The user changed the prompt or title before starting. */
  edited: boolean;
  /** Started by the Settings location with no card; the model heard it in the tool result. */
  auto?: boolean;
}

export type ChatSpawnSuggestionStart =
  | (SpawnSuggestionStartBase & { placement: 'worktree' | 'local'; sessionId: string; branch?: string })
  | (SpawnSuggestionStartBase & { placement: 'here' });

/**
 * How both suggestion cards name the start choices: the tray's split button and session_spawn's
 * approval card. Shared so the two never drift apart.
 */
export const SPAWN_CHOICE_TEXT: Readonly<
  Record<SpawnSuggestionPlacement, { label: string; action: string; hint: string }>
> = {
  worktree: {
    label: 'New session in a worktree',
    action: 'Start in new worktree',
    hint: 'Its own branch and checkout, so it cannot disturb this one.',
  },
  local: {
    label: 'New session in this folder',
    action: 'Start in this folder',
    hint: 'Shares these files; both sessions edit them at once.',
  },
  here: {
    label: 'Run here, in this conversation',
    action: 'Run here',
    hint: 'This conversation does the work itself. No new session.',
  },
};

export interface StartSpawnSuggestionRequest {
  sessionId: string;
  suggestionId: string;
  placement: SpawnSuggestionPlacement;
  prompt: string;
  title: string;
  /** Required for a worktree start; ignored by the others. */
  branch?: string;
}

/** Branch a side chat off `sessionId` about text the user highlighted in its thread. */
export interface StartSideChatRequest {
  sessionId: string;
  selection: string;
}

export type StartSideChatResult = { ok: true; session: ChatSessionSummary } | { ok: false; error: string };

export type SpawnSuggestionResult = { ok: true; suggestion: ChatSpawnSuggestion } | { ok: false; error: string };

/**
 * A session_send that did not happen, and which bound or precondition stopped it.
 *
 * 'hops' and 'fan-out' are the two halves of the cycle bound - chain length and branching -
 * and are told apart because only one of them is worth waiting out: a turn that has run out of
 * hops will never get more, and saying so stops the model retrying.
 */
export type RelayRefusal =
  'hops' | 'fan-out' | 'no-target' | 'ambiguous' | 'archived' | 'self' | 'empty-message' | 'held-full' | 'unavailable';

/**
 * The server-side prompt cache a reply left behind. `cachedAt` is the last request's first
 * token (or its end when nothing streamed), which is after the cache was written, so an
 * expiry read off it is late by at most the prompt's processing time, never early.
 */
export interface ChatPromptCacheStamp {
  cachedAt: number;
  ttl: PromptCacheTtl;
  /** The cache is per model, so a conversation switched since holds none on its new one. */
  model: string;
}

/**
 * One tool round of a reply: what the model said, and then what it went on to run.
 *
 * Holds call IDS rather than the calls, so a call has exactly one home - the message's
 * `toolCalls` - and a round naming one that is no longer there draws prose with no row instead
 * of the same row twice.
 */
export interface ChatRoundTiming {
  startedAt: number;
  /** The first streamed delta of any kind; absent when the stream produced nothing. */
  firstTokenAt?: number;
  /** The first and last thinking frames, readable or a bare marker around omitted thinking. */
  firstReasoningAt?: number;
  lastReasoningAt?: number;
  /** The first delta with visible text. */
  firstTextAt?: number;
  endedAt: number;
}

export interface ChatReplyRound {
  text: string;
  toolCallIds: string[];
  /** Epoch ms, display and diagnosis only; absent on rounds stored before timing was kept. */
  timing?: ChatRoundTiming;
  /** What this round's request cost, as the server reported it. Never sent to the model. */
  usage?: ChatUsage;
  /** The model this round's request went to; a continued reply's rounds can differ. Absent on older rounds. */
  model?: string;
  /**
   * The model's readable reasoning before this round's prose, drawn in the transcript as a row
   * that is closed by default (ReasoningRow) and never drawn for the round still streaming -
   * the status line speaks for that one, and the same thought in both places is it twice.
   *
   * Never the replay channel: what goes back to the provider is the message's opaque
   * `thinking`, never this.
   */
  reasoning?: string;
  /**
   * Main only: what this round put on the wire, so later requests replay the turn byte for byte and
   * read the cache entry its last round wrote (see toCompletionMessages). The exception is a round
   * that attached tool images, whose images turn is not replayed (see sentRounds in ChatService). Absent on older rounds.
   * Persisted with the session, but stripped before the renderer sees it (sessionForRenderer).
   */
  sent?: ChatSentRound;
  /**
   * The server's id for this round's request: the `X-Request-ID` it was sent with, as the stream's
   * `meta` event echoed it. The key that counts the round's charge exactly once. Absent on older
   * rounds and on servers that send no `meta`.
   */
  requestId?: string;
  /** What the server's ledger recorded for this round's request; see ChatSettledCharge. */
  settled?: ChatSettledCharge;
}

/**
 * The charge the server committed for one request, from the stream's `settled` event. Unlike
 * `usage.creditsUsed`, computed before settlement, this is what the ledger holds. Stored only:
 * totals still come from `usage`.
 */
export interface ChatSettledCharge {
  creditsCharged: number;
  usdCost?: number;
  /** The server run the charge was billed under, as the `settled` event echoed it; absent outside a run. */
  runId?: string;
}

/** A round's assistant message as sent, plus any app text appended to its last tool result. */
export interface ChatSentRound {
  thinking?: unknown[];
  text: string;
  resultNote?: string;
}

/**
 * The stop reasons that mean the agent loop ran out of ITS budget rather than the model
 * finishing, the server truncating, or the user pressing Stop.
 *
 * Every one of them describes a turn that was still working when it was cut, so all three are
 * resumable: the transcript already ends on a complete round of tool results, which is exactly
 * the state a fresh request needs to carry on from. Callers that care about "stopped short vs
 * answered" - the Continue affordance, and a parent reading a spawned session's outcome - go
 * through here so a fourth budget added later reaches both without being wired twice.
 */
export function isTurnBudgetStop(reason?: string): boolean {
  return reason === 'tool_turn_limit' || reason === 'turn_time_limit' || reason === 'tool_stall_limit';
}

/**
 * The stop reason of a turn cut short because the session could not be renewed. The message
 * also carries `error`, for readers that only know failed vs not; the thread shows it as a
 * paused turn instead, under the one re-auth notice, rather than as a red line per message.
 */
export const SESSION_EXPIRED_STOP = 'session_expired';

/** The stop reason of a turn a model server refused with 401 or 403; the thread offers to enter new credentials. */
export const SERVER_CREDENTIALS_STOP = 'server_credentials';

/** The stop reason of a turn that could not open a connection to the Bike4Mind server; a local loop requeues it. */
export const SERVER_UNREACHABLE_STOP = 'server_unreachable';

/**
 * The stop reason of a turn the server refused because its orchestration run's credit budget is
 * used up. Resumable: refused before the provider ran, so the transcript ends on a request
 * boundary, and raising the budget continues every session the run paused.
 */
export const RUN_BUDGET_STOP = 'run_budget_exhausted';

/**
 * The stop reason of a turn the host was not running to finish: it stopped (crashed, was killed,
 * or the machine went down) while the turn was in flight, and the startup sweep
 * (host/recovery/startupSweep) marked it. Resumable: only settled replies are stored, so the
 * transcript ends on the user's prompt or on a complete round, as an expired session's does.
 */
export const HOST_STOPPED_STOP = 'host_stopped';

/** How a turn stopped with HOST_STOPPED_STOP reads wherever it is shown. */
export const HOST_STOPPED_LABEL = 'Interrupted: the host stopped';

/** What raising a run budget did: how many paused sessions it continued, or why it was refused. */
export type RaiseRunBudgetResult = { ok: true; resumed: number } | { ok: false; error: string };

/**
 * Whether Continue can carry the turn on in place. A turn cut by an expired session stopped at
 * a request boundary - before any of that request streamed - so its transcript ends where a
 * budget-stopped one does, or on the user's own prompt.
 */
export function isResumableStop(reason?: string): boolean {
  return (
    isTurnBudgetStop(reason) ||
    reason === SESSION_EXPIRED_STOP ||
    reason === RUN_BUDGET_STOP ||
    reason === HOST_STOPPED_STOP
  );
}

/**
 * Rides in `notes` with a message typed while the turn ran, so the model answers it without
 * dropping the task. Written by ChatService.takeArrivals; the thread reads it to caption the bubble.
 */
export const MID_TURN_NOTE =
  'The user sent this while you were still working. Answer or act on it now, then carry on with the task unless it changes what they want.';

/** A message the user typed that reached a turn already running, rather than starting one. */
export function sentWhileWorking(message: Pick<ChatMessage, 'system' | 'notes'>): boolean {
  return !message.system && (message.notes ?? []).includes(MID_TURN_NOTE);
}
