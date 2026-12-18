import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type KeyboardEvent,
  type ReactNode,
  type SyntheticEvent,
} from 'react';
import Alert from '@mui/joy/Alert';
import Box from '@mui/joy/Box';
import Button from '@mui/joy/Button';
import CircularProgress from '@mui/joy/CircularProgress';
import Dropdown from '@mui/joy/Dropdown';
import IconButton from '@mui/joy/IconButton';
import ListItemDecorator from '@mui/joy/ListItemDecorator';
import Menu from '@mui/joy/Menu';
import MenuButton from '@mui/joy/MenuButton';
import MenuItem from '@mui/joy/MenuItem';
import Stack from '@mui/joy/Stack';
import Textarea from '@mui/joy/Textarea';
import Tooltip from '@mui/joy/Tooltip';
import Typography from '@mui/joy/Typography';
import type { ChatQueuedMessage, ChatSessionMode, ChatSessionSummary } from '@shared/chat';
import { AttachmentRow } from './Attachments';
import { UploadChips } from './UploadChips';
import { QuoteChip } from './QuoteChip';
import { findCommand, matchCommands, type ComposerCommand } from './commands';
import { ComposerHighlight, type HighlightToken } from './ComposerHighlight';
import { caretInCode, caretInFencedBlock, codeRanges, fenceKeyAction, type ComposerEdit } from './composerMarkdown';
import {
  appendToDraft,
  attachShortcut,
  COMPOSER_BUTTON_LABELS,
  type ComposerFill,
  composerButtonAction,
  composerEscapeAction,
  composerKeyAction,
  composerMenuAction,
  composerPlaceholder,
  composerSubmitAction,
  isAttachChord,
  recallPromptAction,
  shownSuggestion,
  type PromptRecall,
} from './composerInput';
import { useShowDollarCosts } from './costDisplay';
import { dictationEdit, type DictationPlatform } from './dictation';
import { DictationAlert, DictationButton } from './DictationButton';
import { ArrowUpIcon, FolderPlusIcon, PaperclipIcon, StopIcon } from './icons';
import { COLUMN_PADDING, contentColumnSx } from './layout';
import { isMac, isWindows } from './platform';
import { mergeIntoDraft } from './queuedMessages';
import { highlightedTokens, insertSkill, matchSkills, skillChipColor, skillQuery } from './skillMenu';
import { SessionMentionPicker } from './SessionMentionPicker';
import {
  expandMentions,
  insertMention,
  locateMentions,
  matchSessions,
  mentionableSessions,
  mentionQuery,
  type MentionableSession,
  type RecordedMention,
} from './sessionMentionMenu';
import { composerDrafts, useComposerDraftsHydrated } from './composerDrafts';
import { SkillPicker } from './SkillPicker';
import {
  allowanceArc,
  allowanceColor,
  creditAllowancePercent,
  describeUsage,
  usageLabel,
  type ComposerUsage,
} from './statusLine';
import { toAttachmentInputs, type AttachmentDraft } from './useAttachments';
import { useDictation } from './useDictation';
import { useOnline } from './useOnline';
import { readWebUploadNoticeSeen, showWebUploadNotice, WEB_UPLOAD_NOTICE } from './webUploadState';
import type { SkillsController } from './useSkills';
import { CONTROL_HEIGHT } from '../themeComponents';

const ATTACH_SHORTCUT = attachShortcut(isMac);

// Joy's Switch, Checkbox, Radio and Slider are all inputs, and focus stays on one after a click.
const TEXT_FIELD = [
  'textarea',
  'select',
  'input:not([type="checkbox"]):not([type="radio"]):not([type="range"]):not([type="button"]):not([type="submit"]):not([type="reset"]):not([type="file"]):not([type="color"])',
].join(', ');

function isTextField(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return target.isContentEditable || target.matches(TEXT_FIELD);
}

const NO_PROMPTS: readonly string[] = [];

const DICTATION_PLATFORM: DictationPlatform = isMac ? 'mac' : isWindows ? 'windows' : 'other';

export function Composer({
  sessionId,
  disabled,
  streaming,
  attachments,
  canAttach = true,
  blockedReason,
  blockedAction,
  blockedNotice,
  notReady,
  usage,
  contextStatus,
  placeholder = 'Send a message...',
  disabledPlaceholder,
  onSend,
  onStop,
  onRunCommand,
  offeredCommands,
  sessionMode = 'chat',
  returned,
  onReturnedConsumed,
  fill,
  webLinked = false,
  onFillConsumed,
  focusRequest,
  quote,
  onRemoveQuote,
  footer,
  leading,
  skills,
  mentionSessions,
  suggestion,
  onSuggestionDismissed,
  onBrowseSkillMarket,
  addFolder,
  dictation,
  promptHistory = NO_PROMPTS,
}: {
  sessionId: string | null;
  /** This conversation's sent prompts, newest first, for Up-arrow recall (promptHistory). */
  promptHistory?: readonly string[];
  disabled: boolean;
  streaming: boolean;
  attachments: AttachmentDraft;
  /** The session is synced with a web chat, so sent files are uploaded to the user's web files. */
  webLinked?: boolean;
  /**
   * False hides attaching (the button, the menu item, Cmd/Ctrl+U and pasting files) for a host
   * that takes no uploads. Files already staged and uploads in flight stay.
   */
  canAttach?: boolean;
  /** Prompt for an empty composer. A Code session asks for a task, a Chat session for a message. */
  placeholder?: string;
  /**
   * Why this turn cannot be sent as composed - an image on a model known not to read them, or
   * a Code session with no project folder chosen. Shown in full and blocks Send: the
   * alternative is a request that is refused for reasons the user never sees.
   */
  blockedReason?: string | null;
  /** A button beside `blockedReason` that fixes it. */
  blockedAction?: { label: string; onClick: () => void } | null;
  /** Shown in place of `blockedReason`'s text when the fix is a control of its own, such as Start Ollama. */
  blockedNotice?: ReactNode;
  /**
   * A word for the idle indicator naming a state that is not ready to send - "No folder" for a
   * Code session with no project. It blocks Send and draws NO banner: the control that answers
   * it is a few pixels above, and a line of prose repeating what that control already says is
   * noise. Main refuses the turn regardless; this is so the button agrees with it.
   */
  notReady?: string | null;
  /**
   * What the idle indicator says INSTEAD of a bare "Ready": the personal credit balance against
   * its monthly allowance. Only the idle case - the three states above all name something the user may
   * need to act on, and those still win.
   */
  usage?: ComposerUsage | null;
  /** The context ring, left of the credits ring; hidden while `disabled` or `notReady`, as that ring is. */
  contextStatus?: ReactNode;
  /**
   * What the placeholder says while `disabled` holds - the step that IS open, named by the
   * owner, which is the only side that knows whether there is no session, or one being made.
   */
  disabledPlaceholder?: string;
  onSend: (text: string) => void;
  onStop: () => void;
  /**
   * Run a slash command. Omitted in tests and in any host that offers none, which leaves the
   * command rows out of the `/` menu and `/clear` an ordinary message.
   *
   * It is a separate channel from `onSend` on purpose: a command is an action this app takes,
   * and nothing typed here can reach the model through it. See commands.ts.
   */
  onRunCommand?: (name: string, args: string) => void;
  /** The commands the session's host can run; left out, every command of the mode is offered. */
  offeredCommands?: ReadonlySet<string>;
  /** Opens the Skill Market, offered from the `/` menu when there are no skills to pick. */
  onBrowseSkillMarket?: () => void;
  /**
   * "Add folder" in the "+" menu. Omitted, "+" stays the plain attach button. Its own `disabled`,
   * because a Chat with no conversation yet can still start one from here.
   */
  addFolder?: { onClick: () => void; disabled?: boolean } | null;
  /**
   * The mic beside "+": dictate into the draft. Omitted in tests and in any host that has none, which
   * leaves the mic out. `signedIn` false keeps the mic but sends it to sign-in instead of recording.
   */
  dictation?: { signedIn: boolean };
  /** Decides which commands are offered: some act only on a Code session. */
  sessionMode?: ChatSessionMode;
  /**
   * Messages the queue handed back, to take into the draft. Anything the user is midway
   * through typing is kept: the returned text is appended to it, never swapped for it.
   * `onReturnedConsumed` acknowledges the batch so it is taken in exactly once.
   */
  returned?: { id: number; messages: ChatQueuedMessage[] } | null;
  onReturnedConsumed?: () => void;
  /**
   * Text to put in the box in place of the draft (or after it, with `append`), focused with the
   * caret at its end - a blank chat's suggestion, or a part picked in the model pane. Taken once per
   * id, like `returned`, so picking the same card twice works.
   */
  fill?: ComposerFill | null;
  onFillConsumed?: () => void;
  /** Bumped to move the keyboard into the box, caret at the end, without touching the draft. */
  focusRequest?: number;
  /** The passage the next message replies to, shown above the box; see quotedMessage. */
  quote?: string | null;
  onRemoveQuote?: () => void;
  /**
   * Controls that belong to the next turn rather than to the app - the model picker. As a
   * function it is handed the row's indicators (context and credits rings) to place itself.
   */
  footer?: ReactNode | ((indicators: ReactNode) => ReactNode);
  /**
   * Sits beside the attach button, on the left of the same row - the approval-mode pill. Its
   * place is load-bearing: a permission the user cannot see without opening something is a
   * permission they will forget they granted.
   */
  leading?: ReactNode;
  /**
   * The skills `/name` can run here. Omitted in tests and in any host that has none, which
   * simply leaves `/` an ordinary character.
   */
  skills?: SkillsController;
  /**
   * The sessions `@` can name. Omitted in tests and in any host that has none, which leaves `@`
   * an ordinary character. The open and archived ones are filtered out here.
   */
  mentionSessions?: readonly ChatSessionSummary[];
  /**
   * A guess at the next message, drawn greyed out INSIDE the empty input - the one place a user
   * looking at a finished reply is already looking. Tab takes it into the draft.
   *
   * It is a draft and never a turn. Tab fills the box and stops there; Enter still sends
   * whatever is actually in the box, so taking a suggestion and sending it are two separate
   * keystrokes with the user's own decision in between. Nothing here submits, and there is no
   * setting that makes it - a hint that sent itself would let model output choose the next turn.
   */
  suggestion?: string | null;
  /**
   * A draft went out, so the hint has served its turn. Typing over it or taking it with Tab does
   * NOT end it: emptying the box again brings it back, until a send or the next turn.
   */
  onSuggestionDismissed?: () => void;
}) {
  const showDollars = useShowDollarCosts();
  // Starts from the saved draft: an empty first render would reach the save effect below and clear
  // it on disk until the restored text is saved again.
  const [text, setText] = useState(() => (sessionId && composerDrafts.state.getState().drafts[sessionId]) || '');
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  // Where the caret is, so the `/` menu answers the token being typed wherever it sits in the draft.
  const [caret, setCaret] = useState(0);
  // A selection to restore once a programmatic draft change has rendered.
  const pendingCaret = useRef<{ start: number; end: number } | null>(null);

  // Per-conversation draft: this component is not keyed on the session (unlike the thread beside
  // it), so it saves and restores text across switches. Cmd+1-9 (SessionList) has no text-field
  // guard, so switching mid-draft is routine. The text is also saved to disk (./composerDrafts),
  // so it survives a quit, a reload or a crash. Attachments deliberately do not work this way; see
  // useAttachmentDraft.
  const latest = useRef(text);
  latest.current = text;
  const draftSessionId = useRef(sessionId);
  draftSessionId.current = sessionId;
  const draftsHydrated = useComposerDraftsHydrated();

  useLayoutEffect(() => {
    const kept = (sessionId && composerDrafts.state.getState().drafts[sessionId]) || '';
    setText(kept);
    setCaret(kept.length);
    pendingCaret.current = null;
    // Reads the text through a ref: this runs with the session it is leaving, one render after
    // the last keystroke that went into it.
    return () => {
      if (!sessionId) return;
      composerDrafts.update(sessionId, latest.current);
    };
  }, [sessionId]);

  // Saved drafts are read in asynchronously at launch; one that lands after this conversation
  // opened is restored unless the user has already started typing.
  useLayoutEffect(() => {
    if (!draftsHydrated || !sessionId || latest.current !== '') return;
    const kept = composerDrafts.state.getState().drafts[sessionId];
    if (!kept) return;
    setText(kept);
    setCaret(kept.length);
    pendingCaret.current = { start: kept.length, end: kept.length };
  }, [draftsHydrated, sessionId]);

  // Keyed on the text alone and reading the session through a ref: on a switch the first render
  // still holds the previous conversation's text, which must not be written under the new id.
  useEffect(() => {
    if (draftSessionId.current) composerDrafts.update(draftSessionId.current, text);
  }, [text]);

  /** Replace the draft and put the caret at `at` (the end by default), as typing would have. */
  const replaceDraft = (next: string, at: number = next.length, selectionEnd: number = at) => {
    setText(next);
    setCaret(at);
    pendingCaret.current = { start: at, end: selectionEnd };
  };

  /**
   * Make a fence helper's edit (see composerMarkdown.ts). Through `insertText` where the browser
   * has it, so the edit lands on the native undo stack and Cmd+Z takes it back like a keystroke;
   * it also fires the input event, so onChange picks up the new text as usual.
   */
  const applyEdit = (target: HTMLTextAreaElement, edit: ComposerEdit) => {
    target.setSelectionRange(edit.start, edit.end);
    const inserted =
      typeof document.execCommand === 'function' && document.execCommand('insertText', false, edit.insert);
    if (!inserted) {
      // jsdom, or a browser that refuses the command: same text, without the undo entry.
      const next = target.value.slice(0, edit.start) + edit.insert + target.value.slice(edit.end);
      replaceDraft(next, edit.selectionStart, edit.selectionEnd);
      return;
    }
    target.setSelectionRange(edit.selectionStart, edit.selectionEnd);
    setCaret(edit.selectionStart);
  };

  // What Up-arrow last put in the draft; see recallPromptAction.
  const recall = useRef<PromptRecall | null>(null);

  /** A transcript goes in at the caret, through the same edit path as typing so Cmd+Z takes it back. */
  const insertDictation = (transcript: string) => {
    const el = textareaRef.current;
    const value = el?.value ?? latest.current;
    const edit = dictationEdit(value, el?.selectionStart ?? value.length, el?.selectionEnd ?? value.length, transcript);
    if (!el) {
      replaceDraft(value.slice(0, edit.start) + edit.insert + value.slice(edit.end), edit.selectionStart);
      return;
    }
    el.focus();
    applyEdit(el, edit);
  };
  const online = useOnline();
  const dictate = useDictation({
    scope: sessionId,
    disabled,
    signedIn: dictation?.signedIn ?? false,
    online,
    onTranscript: insertDictation,
  });
  const dictationRecording = dictate.state.kind === 'recording';
  const dictationBusy = dictationRecording || dictate.state.kind === 'transcribing';
  const { cancel: cancelDictation, insert: insertRecording } = dictate;
  const finishDictating = () => {
    insertRecording();
    textareaRef.current?.focus();
  };
  const discardDictation = () => {
    cancelDictation();
    textareaRef.current?.focus();
  };

  // Escape cancels wherever focus is: it starts on the insert button, not the draft. The draft's own
  // handler takes it first when focus is there, and this one skips a key that was already handled.
  useEffect(() => {
    if (!dictationRecording) return;
    const onEscape = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      event.preventDefault();
      cancelDictation();
      textareaRef.current?.focus();
    };
    window.addEventListener('keydown', onEscape);
    return () => window.removeEventListener('keydown', onEscape);
  }, [dictationRecording, cancelDictation]);

  useLayoutEffect(() => {
    const target = pendingCaret.current;
    if (target === null) return;
    pendingCaret.current = null;
    textareaRef.current?.setSelectionRange(target.start, target.end);
  }, [text]);

  const hasContent = text.trim().length > 0 || attachments.attachments.length > 0;
  // Read each time it could show: ChatShell marks it seen only once main accepts the send.
  const webUploadNotice =
    webLinked &&
    attachments.attachments.length > 0 &&
    showWebUploadNotice(webLinked, attachments.attachments.length, readWebUploadNoticeSeen());
  const blocked = !!blockedReason || !!notReady;

  const shownUsage = !disabled && !notReady ? (usage ?? null) : null;
  const usageText = shownUsage && usageLabel(shownUsage);
  const usageDetail = shownUsage ? describeUsage(shownUsage, showDollars) : null;
  const allowancePercent = shownUsage
    ? creditAllowancePercent(shownUsage.credits, shownUsage.monthlyAllowance ?? null)
    : null;
  const creditsLow = ['warning', 'danger'].includes(allowanceColor(allowancePercent));

  // See composerInput.ts for what wins here and why.
  const shown = shownSuggestion({ disabled, text, suggestion });
  // `streaming` is NOT here: a send during a live turn is queued, not dropped. It used to be
  // the first condition, which is why pressing Enter mid-reply did nothing at all.
  const canSubmit = hasContent && !disabled && !attachments.busy && !blocked;

  // A draft that names a command is sendable whatever is blocking a TURN: see submit. Without
  // this the button would sit disabled on `/clear` in exactly the conversations most in need of
  // it, while Enter ran it anyway.
  const commandDraft =
    !!onRunCommand && !disabled && composerSubmitAction(text, sessionMode, offeredCommands).kind === 'command';

  // Which of Send/Stop/Queue the one button is. See composerButtonAction, and
  // composerEscapeAction for the way to Stop that Queue takes the button away from.
  // A command draft is never queued: it is an action on this conversation, not the next turn,
  // so the button has to offer to run it now rather than to hold it behind the live reply.
  const buttonAction = composerButtonAction({ streaming: streaming && !commandDraft, hasContent });
  // Stop stays reachable while dictating: a running turn must still be stoppable.
  const waitingOnDictation = dictationBusy && buttonAction !== 'stop';
  const sendDisabled = waitingOnDictation || (buttonAction !== 'stop' && !canSubmit && !commandDraft);
  // The not-ready reason names why Send is disabled; an enabled command button keeps its own label.
  const sendDisabledReason = waitingOnDictation ? 'Finish dictating first' : sendDisabled ? (notReady ?? null) : null;

  /**
   * Send what is in the box - or run it, when what is in the box names a command.
   *
   * The command branch bypasses `canSubmit`'s attachment and blocked checks, because those
   * describe a TURN: `/clear` with an image half uploaded, or in a Code session with no folder
   * chosen, is still a perfectly good thing to ask for. It does need a conversation to act on,
   * which `disabled` is.
   */
  const submit = () => {
    if (dictationBusy) return;
    const draft = text.trim();
    const action = composerSubmitAction(draft, sessionMode, offeredCommands);
    if (action.kind === 'command' && onRunCommand && !disabled) {
      replaceDraft('');
      onSuggestionDismissed?.();
      onRunCommand(action.invocation.command.name, action.invocation.args);
      return;
    }
    if (!canSubmit) return;
    const outgoing = expandMentions(draft, mentions);
    replaceDraft('');
    setMentions([]);
    onSuggestionDismissed?.();
    onSend(outgoing);
  };

  // Text coming back out of the queue - cancelled, or its turn stopped or failed. Tracked by
  // batch id rather than by content, so cancelling the same message twice lands twice, and so a
  // re-render between the merge and the acknowledgement cannot merge it again.
  const consumedReturn = useRef<number | null>(null);
  useEffect(() => {
    if (!returned || consumedReturn.current === returned.id) return;
    consumedReturn.current = returned.id;
    setText(current => mergeIntoDraft(current, returned.messages));
    onReturnedConsumed?.();
  }, [returned, onReturnedConsumed]);

  const consumedFill = useRef<number | null>(null);
  const [caretRequest, setCaretRequest] = useState(0);
  useEffect(() => {
    if (!fill || consumedFill.current === fill.id) return;
    consumedFill.current = fill.id;
    setText(current => (fill.append ? appendToDraft(current, fill.text) : fill.text));
    setCaretRequest(request => request + 1);
    onFillConsumed?.();
  }, [fill, onFillConsumed]);
  useEffect(() => {
    if (focusRequest) setCaretRequest(request => request + 1);
  }, [focusRequest]);
  // After the commit that put the text in, so the caret lands past it and not at its old length.
  useLayoutEffect(() => {
    const el = textareaRef.current;
    if (!caretRequest || !el) return;
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
  }, [caretRequest]);

  /**
   * The `/` menu.
   *
   * Open is DERIVED from the text and caret rather than stored, so there is no state to get out
   * of step with what is on screen: the menu is showing exactly when the caret ends a bare
   * `/token`, at the start of the draft or after a space (see skillQuery). Escape is the one
   * thing that needs memory, and it is remembered against the text that was dismissed - so
   * typing another character brings the menu back, which is what makes Escape "not this one"
   * rather than "not until I reload".
   *
   * Commands are offered only when the token is the whole draft: running one replaces the turn,
   * so a command taken from mid-sentence would discard the sentence. Skills go anywhere.
   */
  const [dismissed, setDismissed] = useState<string | null>(null);
  const [activeIndex, setActiveIndex] = useState(0);
  // Which session each chosen `@Title` in the draft stands for; see the `@` menu below.
  const [mentions, setMentions] = useState<RecordedMention[]>([]);

  // A `/path` or an `@decorator` in code is code, not a request for a skill or a session.
  const code = useMemo(() => codeRanges(text), [text]);
  const inBlock = caretInFencedBlock(text, caret);
  const inCode = caretInCode(text, caret, code, inBlock);
  const token = (skills || onRunCommand) && !disabled && !inCode ? skillQuery(text, caret) : null;
  const query = token?.query ?? null;
  const offerCommands = !!onRunCommand && !!token?.wholeDraft;
  const commandMatches = useMemo(
    () => (offerCommands && query !== null ? matchCommands(query, sessionMode, offeredCommands) : []),
    [offerCommands, query, sessionMode, offeredCommands]
  );
  const wholeDraft = token?.wholeDraft;
  const matches = useMemo(
    () => (skills && query !== null ? matchSkills(skills.skills, query, !wholeDraft) : []),
    [skills, query, wholeDraft]
  );
  // One list for the keyboard: commands first, then skills, which is also the order drawn.
  const menuCount = commandMatches.length + matches.length;
  const pickerOpen = query !== null && dismissed !== text && (menuCount > 0 || !!skills);

  // Whenever the filter changes the old highlight means nothing: it pointed into a different
  // list, and leaving it would arm Enter with whatever now happens to sit at that index.
  useEffect(() => {
    setActiveIndex(0);
  }, [query]);

  // Re-read on the keystroke that opens the menu, not on an interval: a skill written since the
  // window opened should be there, and this is the only moment anyone is looking.
  const justOpened = useRef(false);
  useEffect(() => {
    if (!pickerOpen) {
      justOpened.current = false;
      return;
    }
    if (justOpened.current) return;
    justOpened.current = true;
    void skills?.refresh();
  }, [pickerOpen, skills]);

  const pick = (name: string) => {
    if (!token) return;
    // In place, so a skill picked mid-sentence keeps the words around it. See insertSkill for
    // the trailing space, which is what closes the menu.
    const next = insertSkill(text, token, name);
    replaceDraft(next.text, next.caret);
    setDismissed(null);
    textareaRef.current?.focus();
  };

  /**
   * The tokens drawn as pills behind the text: known skills anywhere, a command only where it
   * would run. Coloured like the picker's source chips, so the pill says where a skill came from.
   */
  const highlights = useMemo<HighlightToken[]>(() => {
    const bySkill = new Map((skills?.skills ?? []).map(skill => [skill.name, skill]));
    const isCommand = (name: string) => !!onRunCommand && !!findCommand(name, sessionMode, offeredCommands);
    const skillTokens = highlightedTokens(text, new Set(bySkill.keys()), isCommand).map<HighlightToken>(mention => {
      const skill = bySkill.get(mention.name);
      return { ...mention, color: skill ? skillChipColor(skill.source) : 'primary' };
    });
    // A skill pill wins where a title happens to contain one: overlapping marks would paint twice.
    const mentionTokens = locateMentions(text, mentions)
      .filter(found => !skillTokens.some(token => found.start < token.end && token.start < found.end))
      .map<HighlightToken>(found => ({
        name: found.mention.title,
        start: found.start,
        end: found.end,
        color: 'primary',
      }));
    return [...skillTokens, ...mentionTokens].sort((a, b) => a.start - b.start);
  }, [text, skills, onRunCommand, sessionMode, offeredCommands, mentions]);

  /**
   * Taking a command out of the menu RUNS it, where taking a skill only fills the draft.
   *
   * The difference is which way round the argument works. A skill's arguments are the point of
   * invoking it, so the menu hands the user a line to finish; a command's are optional, and
   * `/compact focus on the auth work` is typed in full and sent without the menu being involved
   * at all - by then the draft is no longer a bare token, so the menu has already closed.
   */
  const runCommand = (command: ComposerCommand) => {
    setDismissed(null);
    if (command.requiresArgument) {
      replaceDraft(`/${command.name} `);
      textareaRef.current?.focus();
      return;
    }
    replaceDraft('');
    onRunCommand?.(command.name, '');
    textareaRef.current?.focus();
  };

  /**
   * The `@` menu. Derived from the text and caret like the `/` menu, and open only while some
   * session answers: an empty box would just be in the way of typing an `@` for any other reason.
   * `mentions` remembers which session each chosen `@Title` stands for, because the text alone
   * cannot say; they become markup on submit (see expandMentions).
   */
  const candidates = useMemo(
    () => (mentionSessions ? mentionableSessions(mentionSessions, sessionId) : []),
    [mentionSessions, sessionId]
  );
  const mentionToken = mentionSessions && !disabled && !inCode ? mentionQuery(text, caret) : null;
  const mentionQueryText = mentionToken?.query;
  const mentionMatches = useMemo(
    () => (mentionQueryText === undefined ? [] : matchSessions(candidates, mentionQueryText)),
    [candidates, mentionQueryText]
  );
  const mentionOpen = mentionQueryText !== undefined && dismissed !== text && mentionMatches.length > 0;
  useEffect(() => {
    setActiveIndex(0);
  }, [mentionQueryText]);

  const pickMention = (session: MentionableSession) => {
    if (!mentionToken) return;
    const next = insertMention(text, mentionToken, session.title);
    replaceDraft(next.text, next.caret);
    setMentions(current => [
      ...current.filter(mention => mention.id !== session.id),
      { id: session.id, title: session.title },
    ]);
    setDismissed(null);
    textareaRef.current?.focus();
  };

  const takeMenuRow = (index: number) => {
    if (mentionOpen) {
      const session = mentionMatches[index];
      if (session) pickMention(session);
      return;
    }
    const command = commandMatches[index];
    if (command) {
      runCommand(command);
      return;
    }
    const skill = matches[index - commandMatches.length];
    if (skill) pick(skill.name);
  };

  /**
   * Enter sends, Shift+Enter breaks the line, Tab takes the hint, Escape closes the menu or
   * stops the turn. Which is which lives in composerInput.ts, where the rule that accepting is
   * not sending and the rule that Escape stops a live turn are both stated and tested.
   *
   * The skill menu is asked FIRST, because while it is open it is the list the user is looking
   * at and Enter/Tab/Escape belong to it. Enter and Tab cannot both be wanted in practice - a
   * suggestion is only offered into an EMPTY input, and the menu only opens once a `/` has been
   * typed - but the order is stated rather than left to that coincidence, so a later change to
   * either condition cannot quietly make Tab do the wrong one. Escape genuinely is contested,
   * and its precedence is decided in one place rather than by where the branches happen to sit.
   */
  const escapedLast = useRef(false);
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    // While an IME is composing (Japanese, Chinese, Korean), Enter confirms the candidate and
    // Escape cancels it: the keys belong to the input method, not to send, stop or the menus.
    if (event.nativeEvent.isComposing) return;
    // Escape then Tab leaves a fenced block, where Tab otherwise indents; see fenceKeyAction.
    const tabReleased = escapedLast.current;
    // A modifier keydown (the Shift before Shift+Tab) must not cancel the Escape-then-Tab release.
    if (!['Shift', 'Control', 'Alt', 'Meta'].includes(event.key)) escapedLast.current = event.key === 'Escape';

    if (event.key === 'Escape' && dictationRecording) {
      event.preventDefault();
      discardDictation();
      return;
    }

    if (event.key === 'Escape') {
      const escape = composerEscapeAction({ pickerOpen: pickerOpen || mentionOpen, streaming });
      if (escape === 'default') return;
      event.preventDefault();
      if (escape === 'dismiss-picker') setDismissed(text);
      else onStop();
      return;
    }

    const rowCount = mentionOpen ? mentionMatches.length : menuCount;
    const menu = composerMenuAction(event.key, event.shiftKey, { open: pickerOpen || mentionOpen, count: rowCount });
    if (menu !== 'default') {
      event.preventDefault();
      if (menu === 'next') setActiveIndex(current => (current + 1) % rowCount);
      else if (menu === 'previous') setActiveIndex(current => (current - 1 + rowCount) % rowCount);
      else takeMenuRow(Math.min(activeIndex, rowCount - 1));
      return;
    }

    const target = event.currentTarget;
    const recalled = recallPromptAction(
      event,
      { text, selectionStart: target.selectionStart, selectionEnd: target.selectionEnd },
      promptHistory,
      recall.current
    );
    if (recalled) {
      event.preventDefault();
      recall.current = recalled.recall;
      // Caret at the start, so the next Up goes further back.
      replaceDraft(recalled.text, 0);
      return;
    }

    const fence = fenceKeyAction(
      event,
      { text, selectionStart: target.selectionStart, selectionEnd: target.selectionEnd },
      tabReleased
    );
    if (fence.kind !== 'default') {
      event.preventDefault();
      if (fence.kind === 'submit') submit();
      else if (fence.kind === 'edit') applyEdit(target, fence.edit);
      return;
    }

    const action = composerKeyAction(event.key, event.shiftKey, !!shown);
    if (action === 'default') return;
    event.preventDefault();
    if (action === 'submit') {
      submit();
      return;
    }
    // Fills the draft and stops. The user still has to press Enter, on text they can now read
    // and edit - which is the whole reason this is a different key from the one that sends.
    if (shown) replaceDraft(shown);
  };

  // Read inside the window listener so it is bound once, not rebuilt on every draft keystroke.
  const attachBlocked = disabled || attachments.busy || !canAttach || dictationRecording;
  const attach = useRef({ blocked: attachBlocked, pick: attachments.pick });
  attach.current = { blocked: attachBlocked, pick: attachments.pick };

  /**
   * Cmd/Ctrl+U opens the picker wherever focus is on the conversation screen - the draft, a
   * button, or nothing - except another text field, which is someone typing elsewhere, and
   * under a modal. The settings, customize and artifacts screens need no check: they replace
   * the conversation, and unmount this component with it.
   */
  useEffect(() => {
    const onWindowKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.defaultPrevented || !isAttachChord(event)) return;
      if (event.target !== textareaRef.current && isTextField(event.target)) return;
      if (document.querySelector('[aria-modal="true"]')) return;
      event.preventDefault();
      // A held chord auto-repeats, and each repeat would queue another OS dialog behind this one.
      if (event.repeat || attach.current.blocked) return;
      void attach.current.pick();
    };
    window.addEventListener('keydown', onWindowKeyDown);
    return () => window.removeEventListener('keydown', onWindowKeyDown);
  }, []);

  /**
   * The screenshot path, and the one that has to feel free: cmd-shift-4 then cmd-v.
   *
   * Only claims the paste when the clipboard actually carries files. Pasting text alongside an
   * image (a browser copy) must still land in the textarea, so the default is left alone unless
   * there is nothing but files to take.
   */
  const onPaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const files = Array.from(event.clipboardData?.files ?? []);
    if (files.length === 0 || !canAttach) return;
    event.preventDefault();
    void toAttachmentInputs(files).then(inputs => attachments.add(inputs));
  };

  // The row's indicators, handed to a footer that wants to keep them on one line with its own
  // last control (see ChatShell: the model picker), so a narrow row never strands them.
  const indicators = (
    <>
      {!disabled && !notReady && contextStatus}

      {/* Only once the allowance runs low: otherwise the balance lives in the context ring's
      tooltip, so the row keeps a single indicator. */}
      {shownUsage && creditsLow && (
        <Tooltip
          title={usageDetail ?? ''}
          placement="top"
          variant="soft"
          size="sm"
          disableHoverListener={!usageDetail}
          // Preserved so the tooltip keeps the one-fact-per-line shape it is built with.
          sx={{ whiteSpace: 'pre-line', maxWidth: 360 }}
        >
          {/* A wrapper rather than the ring itself, so the hover target keeps its own box
          and the tooltip has something to hold on to at any ring size. */}
          <Box sx={{ display: 'inline-flex' }} data-testid="composer-status">
            <CircularProgress
              determinate
              value={allowancePercent === null ? 0 : allowanceArc(allowancePercent)}
              color={allowanceColor(allowancePercent)}
              // Sized off the text rather than off Joy's own scale: this sits in a row of
              // body-xs controls, and the smallest preset is half again as tall as they are.
              sx={{
                '--CircularProgress-size': '14px',
                '--CircularProgress-trackThickness': '2px',
                '--CircularProgress-progressThickness': '2px',
                ...(allowancePercent === null ? { opacity: 0.5 } : {}),
              }}
              aria-label={usageText ?? 'Credits'}
              data-testid="composer-status-ring"
            />
          </Box>
        </Tooltip>
      )}
    </>
  );

  return (
    <Box>
      {attachments.rejected.length > 0 && (
        <Box sx={{ ...contentColumnSx, mt: 1 }}>
          <Alert
            size="sm"
            color="warning"
            variant="soft"
            sx={{ cursor: 'pointer' }}
            onClick={attachments.dismissRejected}
            data-testid="attachment-rejected"
          >
            <Stack>
              {attachments.rejected.map(item => (
                <Typography key={`${item.name}:${item.reason}`} level="body-xs">
                  {item.name}: {item.reason}
                </Typography>
              ))}
            </Stack>
          </Alert>
        </Box>
      )}

      {blockedReason && (
        <Box sx={{ ...contentColumnSx, mt: 1 }}>
          <Alert
            size="sm"
            color="warning"
            variant="soft"
            // A notice carries its own live region; inside role="alert" its status would be announced twice.
            role={blockedNotice ? 'group' : 'alert'}
            data-testid="composer-blocked-reason"
            endDecorator={
              blockedAction && (
                <Button
                  size="sm"
                  variant="soft"
                  color="warning"
                  onClick={blockedAction.onClick}
                  data-testid="composer-blocked-action-btn"
                >
                  {blockedAction.label}
                </Button>
              )
            }
          >
            {blockedNotice ?? blockedReason}
          </Alert>
        </Box>
      )}

      {dictate.state.kind === 'error' && (
        <Box sx={{ ...contentColumnSx, mt: 1 }}>
          <DictationAlert
            problem={dictate.state.problem}
            platform={DICTATION_PLATFORM}
            onDismiss={dictate.dismissError}
            onOpenSettings={dictate.openSettings}
          />
        </Box>
      )}

      {quote && (
        <Box sx={{ ...contentColumnSx, pt: 1.5 }}>
          <QuoteChip quote={quote} onRemove={() => onRemoveQuote?.()} />
        </Box>
      )}

      {(attachments.attachments.length > 0 || attachments.uploads.length > 0 || attachments.failed.length > 0) && (
        <Stack spacing={1} sx={{ ...contentColumnSx, pt: 1.5 }}>
          <AttachmentRow sessionId={sessionId} attachments={attachments.attachments} onRemove={attachments.remove} />
          <UploadChips
            uploads={attachments.uploads}
            failed={attachments.failed}
            onCancel={attachments.cancel}
            onRetry={key => void attachments.retry(key)}
            onDismiss={attachments.dismissFailed}
          />
          {webUploadNotice && (
            <Typography level="body-xs" textColor="text.tertiary" data-testid="composer-web-upload-notice">
              {WEB_UPLOAD_NOTICE}
            </Typography>
          )}
        </Stack>
      )}

      {mentionOpen && <SessionMentionPicker sessions={mentionMatches} activeIndex={activeIndex} onPick={pickMention} />}

      <Box sx={{ ...contentColumnSx, pt: 1.5, position: 'relative' }}>
        {pickerOpen && (
          <Box sx={{ position: 'absolute', bottom: '100%', insetInline: `${COLUMN_PADDING}px`, zIndex: 'popup' }}>
            <SkillPicker
              commands={commandMatches}
              skills={matches}
              installedCount={skills?.skills.length ?? 0}
              query={query ?? ''}
              activeIndex={activeIndex}
              untrustedProject={skills?.untrustedProject ?? null}
              skillsUnavailable={skills?.unavailable ?? false}
              onPickCommand={runCommand}
              onPick={skill => pick(skill.name)}
              onTrustProject={() => void skills?.trustProject()}
              onBrowseMarket={onBrowseSkillMarket}
            />
          </Box>
        )}
        {/* Tab indents inside a block, so the way out has to be said. Floated above the box
            rather than given a row, so the composer does not jump as the caret enters a block. */}
        {inBlock && !disabled && (
          <Typography
            id="composer-code-hint"
            level="body-xs"
            textColor="text.tertiary"
            data-testid="composer-code-hint"
            sx={{ position: 'absolute', bottom: '100%', right: 0, pointerEvents: 'none' }}
          >
            {isMac
              ? '\u2318Enter to send \u00b7 Esc then Tab to leave'
              : 'Ctrl+Enter to send \u00b7 Esc then Tab to leave'}
          </Typography>
        )}
        {/* The button rides INSIDE the input rather than beside it. As a sibling in a row it
            took its own width out of the column, so the input's right edge stopped ~74px short
            of where the transcript ends while every other composer row reached it. */}
        <Textarea
          value={text}
          // Only hides the hint (see shownSuggestion), never ends it: emptying the box again
          // brings the same guess back, since nothing has been sent and it still fits the reply.
          onChange={event => {
            pendingCaret.current = null;
            setText(event.target.value);
            setCaret(event.target.selectionStart);
          }}
          onKeyDown={onKeyDown}
          placeholder={composerPlaceholder({ disabled, text, suggestion, placeholder, disabledPlaceholder })}
          disabled={disabled}
          minRows={1}
          maxRows={8}
          // Joy lays a Textarea's root out as a COLUMN, which is what put Send on a second line
          // inside the border. A row puts it on the text's line, and flex-end keeps it against
          // the last one as the box grows. The button stays a flex item rather than being lifted
          // out and positioned over the text, so the width it needs is subtracted from the
          // text's by the layout itself - which is what keeps text off it as the button swaps
          // between states mid-reply. Nothing reserves a fixed width for it, so collapsing the
          // pair to one control needed no number changed here.
          // fontSize rather than size="sm": the smaller size would also shrink the padding and
          // the min-height, and it is only the text that reads too large here. The inner
          // textarea inherits it, so this sets the placeholder and the suggestion hint too.
          // `position: relative` anchors the skill highlight, which is laid over the textarea.
          sx={{ flexDirection: 'row', alignItems: 'flex-end', fontSize: 'sm', position: 'relative' }}
          startDecorator={
            highlights.length > 0 || code.length > 0 ? (
              <ComposerHighlight text={text} tokens={highlights} code={code} textareaRef={textareaRef} />
            ) : undefined
          }
          endDecorator={
            /* One button, never two. Stopping this turn and queueing the next one are still
               different intentions - that has not stopped being true - but a pair of buttons in
               the corner the user is already typing in made the common click a choice, and only
               ever one of the two is the obvious one. So the button is whichever the state makes
               obvious, and the intention it displaces keeps a way through: Escape stops the
               running turn whatever is in the draft, which is what makes Queue safe to show in
               Stop's place. See composerButtonAction and composerEscapeAction.

               The testid stays `chat-send-btn` through all three states rather than changing
               under a test that thought it was asserting presence; `data-composer-action` is
               what says which control this is. */
            <Tooltip
              title={
                buttonAction === 'stop'
                  ? 'Stop generating (Esc)'
                  : (sendDisabledReason ?? COMPOSER_BUTTON_LABELS[buttonAction])
              }
              size="sm"
              variant="soft"
              placement="top"
            >
              {/* Wrapped so the tooltip still has an element to hang off while Send is
                  disabled - a disabled button fires no pointer events of its own. */}
              <Box component="span" sx={{ display: 'inline-flex' }}>
                <IconButton
                  size="sm"
                  variant={buttonAction === 'stop' ? 'soft' : 'solid'}
                  color={buttonAction === 'stop' ? 'neutral' : 'primary'}
                  onClick={buttonAction === 'stop' ? onStop : submit}
                  disabled={sendDisabled}
                  aria-label={sendDisabledReason ?? COMPOSER_BUTTON_LABELS[buttonAction]}
                  data-composer-action={buttonAction}
                  data-testid="chat-send-btn"
                >
                  {buttonAction === 'stop' ? <StopIcon /> : <ArrowUpIcon />}
                </IconButton>
              </Box>
            </Tooltip>
          }
          // onPaste goes on the inner textarea, not Joy's root: the root is a div, and typing
          // the handler for it would lose the element the paste actually happened in.
          slotProps={{
            // Joy's own decorator margins assume the column: a gap ABOVE, and an inline-start
            // pulled back by the difference between the two paddings. In a row that gap is the
            // wrong axis and the negative start would drag the button over the text. The gap
            // between text and button is the textarea's own paddingInlineEnd.
            endDecorator: { sx: { marginBlockStart: 0, marginInlineStart: 0 } },
            // The highlight layer, lifted out of the flex row so it takes no width, and under
            // the textarea (which is raised and transparent) so clicks and text stay its own.
            startDecorator: {
              sx: { position: 'absolute', inset: 0, margin: 0, display: 'block', pointerEvents: 'none' },
            },
            textarea: {
              // Joy stretches the textarea to the flex line, and the button's min-height makes
              // that line taller than one line of text - so the text rendered at the top of the
              // band and every spare pixel fell underneath it (6px above, 13px below). Centring
              // splits them. Only bites while the box is one row; once the text is the tallest
              // item it drives the height itself and this does nothing.
              sx: { alignSelf: 'center', position: 'relative', zIndex: 1, backgroundColor: 'transparent' },
              'data-testid': 'chat-composer-input',
              onPaste,
              // Arrow keys and clicks move the caret without a change event; the `/` menu follows it.
              onSelect: (event: SyntheticEvent<HTMLTextAreaElement>) => setCaret(event.currentTarget.selectionStart),
              // Held so selecting a skill can put focus back where the arguments get typed.
              ref: textareaRef,
              // So the hint is distinguishable from the ordinary placeholder without reading
              // the text, and so a screen reader is told Tab does something here.
              ...(shown ? { 'data-suggested-prompt': shown, 'aria-keyshortcuts': 'Tab' } : {}),
              ...(inBlock && !disabled ? { 'aria-describedby': 'composer-code-hint' } : {}),
            },
          }}
        />
      </Box>

      {/* Attach on the left, what answers the turn on the right - the shape Claude Code uses.
          The window's last row, so a wider gap below than above. Top-aligned so the controls stay
          level with the model when the tune tray wraps, which only lines up their centres if every
          control is one height: the theme sizes Button and IconButton to the sm step but not
          MenuButton (the approval pill, the model and tray pickers), which reads this variable. */}
      <Stack
        direction="row"
        alignItems="flex-start"
        sx={{ ...contentColumnSx, pt: 1, pb: 2, gap: 1, '--Button-minHeight': CONTROL_HEIGHT.sm }}
      >
        {/* No correction of its own: its box goes on the content edge like every other control
            in the column, and the '+' rides inside it. Pulling the box left so the glyph alone
            sat on the line is what used to send its hover surface outside the column. */}
        {!canAttach && !addFolder ? null : addFolder ? (
          <Dropdown>
            <MenuButton
              slots={{ root: IconButton }}
              slotProps={{
                root: { size: 'sm', variant: 'plain', color: 'neutral', 'data-testid': 'composer-plus-btn' },
              }}
              disabled={dictationRecording || (attachBlocked && !!addFolder.disabled)}
              aria-label="Attach a file or add a folder"
            >
              <Typography level="body-lg">+</Typography>
            </MenuButton>
            <Menu size="sm" placement="top-start" data-testid="composer-plus-menu">
              {canAttach && (
                <MenuItem
                  disabled={attachBlocked}
                  onClick={() => void attachments.pick()}
                  aria-keyshortcuts={ATTACH_SHORTCUT.aria}
                  data-testid="composer-attach-item"
                >
                  <ListItemDecorator>
                    <PaperclipIcon />
                  </ListItemDecorator>
                  <Typography level="body-sm" textColor="inherit" sx={{ flex: 1 }}>
                    Attach a file
                  </Typography>
                  <Typography level="body-xs" textColor="text.tertiary" sx={{ pl: 2 }}>
                    {ATTACH_SHORTCUT.label}
                  </Typography>
                </MenuItem>
              )}
              <MenuItem
                disabled={addFolder.disabled}
                onClick={addFolder.onClick}
                data-testid="composer-add-folder-item"
              >
                <ListItemDecorator>
                  <FolderPlusIcon />
                </ListItemDecorator>
                Add folder...
              </MenuItem>
            </Menu>
          </Dropdown>
        ) : (
          <Tooltip title={`Attach a file (${ATTACH_SHORTCUT.label})`} size="sm" variant="soft" placement="top">
            <Box component="span" sx={{ display: 'inline-flex' }}>
              <IconButton
                size="sm"
                variant="plain"
                color="neutral"
                disabled={attachBlocked}
                onClick={() => void attachments.pick()}
                aria-label="Attach a file"
                aria-keyshortcuts={ATTACH_SHORTCUT.aria}
                data-testid="composer-attach-btn"
              >
                <Typography level="body-lg">+</Typography>
              </IconButton>
            </Box>
          </Tooltip>
        )}

        {dictation && (
          <DictationButton
            state={dictate.state}
            signedIn={dictation.signedIn}
            online={online}
            disabled={disabled}
            onStart={dictate.start}
            onInsert={finishDictating}
            onCancel={discardDictation}
          />
        )}

        {leading}

        {/* Takes the rest of the row and wraps in reverse rather than squeezing: whatever does
            not fit (the open tune tray first) drops below the line, so no label is ever cut and
            the model and its ring stay on the row's own line. */}
        <Stack
          direction="row"
          alignItems="center"
          justifyContent="flex-end"
          flexWrap="wrap-reverse"
          sx={{ flex: '1 1 0', minWidth: 0, columnGap: 0.75, rowGap: 0.5 }}
        >
          {typeof footer === 'function' ? (
            footer(indicators)
          ) : (
            <>
              {footer}
              {indicators}
            </>
          )}
        </Stack>
      </Stack>
    </Box>
  );
}
