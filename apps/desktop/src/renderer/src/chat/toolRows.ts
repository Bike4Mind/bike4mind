import type { ChatToolCall, ChatToolStatus } from '@shared/chat';
import { isWebToolCallId } from '@shared/claudeImport';
import { own } from '@shared/ownKeys';
import { grantedRowLabel, parseDirectoryOutcome, REQUEST_DIRECTORY_TOOL_NAME } from '@shared/directoryRequest';
import { MODEL_REQUEST_REFUSED } from '@shared/orchestration';
import { ASK_USER_TOOL_NAME, parseOutcome, parseQuestions } from '@shared/questions';
import { cleanCommand, isShellTool, phrasesFor, type ToolPhrases, withArgument } from '@shared/toolPhrases';
import { WEB_FETCH_TOOL_NAME, hostOf } from '@shared/webSearch';

/**
 * Server tools, as a web chat synced into this app names them. Keyed by the server's tool names,
 * which overlap this app's own (`web_search`, `file_read`) but read differently: a web step is a
 * finished record, so its row is a sentence about what happened there.
 */
const WEB_PHRASES: Record<string, ToolPhrases> = {
  web_search: {
    didAlone: 'Searched the web',
    toAlone: 'search the web',
    many: n => `Searched the web ${n} times`,
    active: 'Searching the web...',
  },
  image_generation: {
    didAlone: 'Generated an image',
    toAlone: 'generate an image',
    many: n => `Generated ${n} images`,
    active: 'Generating an image...',
  },
  file_read: {
    did: 'Read',
    didAlone: 'Read a file',
    toAlone: 'read a file',
    many: n => `Read ${n} files`,
    active: 'Reading files...',
  },
};

/** `deep_research` -> `Deep research`. */
function webToolName(name: string): string {
  const spaced = name.replace(/_/g, ' ').trim().toLowerCase();
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

function webPhrasesFor(name: string): ToolPhrases {
  const known = own(WEB_PHRASES, name);
  if (known) return known;
  const spoken = webToolName(name);
  return {
    didAlone: `Used ${spoken}`,
    toAlone: `use ${spoken}`,
    many: n => `Used ${spoken} ${n} times`,
    active: `Using ${spoken}...`,
  };
}

/** A web step's row: its own phrase table, `Could not ...` on a failure, the query quoted. */
function webToolRowLabel(call: ChatToolCall): string {
  const phrases = webPhrasesFor(call.name);
  if (call.status === 'running') return phrases.active;
  if (call.status !== 'done') return `Could not ${phrases.toAlone}`;
  const query = call.input.query;
  if (call.name === 'web_search' && typeof query === 'string' && query.trim()) {
    return `Searched the web for "${shortenArgument(query)}"`;
  }
  const path = call.input.path;
  if (call.name === 'file_read' && typeof path === 'string' && path.trim()) {
    return `Read ${shortenArgument(path.split(/[\\/]/).filter(Boolean).at(-1) ?? path)}`;
  }
  return phrases.didAlone;
}

/**
 * Which argument a search tool is really about.
 *
 * Both take a path AND a pattern, and the generic order below would name the folder - so every
 * search in a session reads as the same row. What was searched FOR is the part that differs.
 */
const ARGUMENT_PRIORITY: Record<string, readonly string[]> = {
  grep_search: ['pattern', 'path'],
  glob_files: ['pattern', 'path'],
  explore: ['question'],
  web_search: ['query'],
  search_messages: ['query'],
  list_artifacts: ['q'],
  search_lakes: ['query'],
  list_files: ['search'],
  find_user: ['query'],
  screen_capture: ['target'],
  // The title if it was given one, never the seed prompt: that is a paragraph, and a row
  // showing its first 56 characters names the task less well than "Started a session" does.
  session_spawn: ['title'],
  memory_read: ['name'],
  memory_write: ['name'],
  memory_delete: ['name'],
  mcp_add_server: ['name'],
  mcp_update_server: ['server', 'name'],
  mcp_set_server_enabled: ['server'],
  mcp_reconnect_server: ['server'],
  mcp_remove_server: ['server'],
  set_session_pull_request: ['pull_request'],
  skill: ['skill'],
  Task: ['description'],
};

/**
 * Tools whose named argument is a memory slug, shown with the extension the file has.
 *
 * The row names the FILE - "Read local-dev-server-port.md" - rather than the memory's title,
 * because that is what the folder holds and what the model chose; a title would be a second
 * name for the same thing and would not match what memory_read was called with.
 */
const MEMORY_TOOLS = new Set(['memory_read', 'memory_write', 'memory_delete']);

const DEFAULT_ARGUMENT_PRIORITY: readonly string[] = ['path', 'pattern', 'command', 'prompt', 'text', 'id'];

/** "1.2s" for a call that recorded its start and end; undefined for older sessions. */
export function toolDuration(call: ChatToolCall): string | undefined {
  if (call.startedAt === undefined || call.endedAt === undefined) return undefined;
  const ms = Math.max(0, call.endedAt - call.startedAt);
  return ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`;
}

export function summarizeInput(call: ChatToolCall): string {
  const input = call.input ?? {};
  if (call.name === ASK_USER_TOOL_NAME) {
    const parsed = parseQuestions(input.questions);
    return 'questions' in parsed ? parsed.questions.map(entry => entry.question).join(' ') : '';
  }
  // The host, not the URL: what was read is the site, and a query string is not a name.
  if (call.name === WEB_FETCH_TOOL_NAME && typeof input.url === 'string') return hostOf(input.url) || input.url;
  const keys = [...(own(ARGUMENT_PRIORITY, call.name) ?? []), ...DEFAULT_ARGUMENT_PRIORITY];
  for (const key of keys) {
    const value = input[key];
    if (typeof value !== 'string' || value.length === 0) continue;
    return MEMORY_TOOLS.has(call.name) && key === 'name' ? `${value}.md` : value;
  }
  return '';
}

const MAX_ARGUMENT_CHARS = 56;

/**
 * Fit an argument into one quiet line.
 *
 * A path is cut from the FRONT, keeping the last two segments: the tail is what identifies the
 * file, and a row reading "/Users/someone/very/long/checkout/src/..." names nothing at all.
 * Anything else (a command, a pattern) keeps its head, which is where its meaning is.
 */
export function shortenArgument(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  if (flat.length <= MAX_ARGUMENT_CHARS) return flat;

  if (flat.includes('/') && !flat.includes(' ')) {
    const segments = flat.split('/').filter(Boolean);
    const tail = segments.slice(-2).join('/');
    if (tail.length <= MAX_ARGUMENT_CHARS) return `.../${tail}`;
  }
  return `${flat.slice(0, MAX_ARGUMENT_CHARS - 3)}...`;
}

/**
 * One call, as its collapsed row reads.
 *
 * A failure and a refusal get the infinitive: "Ran echo x" on a command the user declined says
 * the opposite of what happened, and a row that misreports the one thing it is there to report
 * is worse than no row.
 */
export function toolRowLabel(call: ChatToolCall): string {
  if (isWebToolCallId(call.id)) return webToolRowLabel(call);
  const phrases = phrasesFor(call.name);
  const argument = shortenArgument(rowArgument(call));

  if (isModelRequestRefusal(call)) {
    const requested = call.input.requested_model_id;
    return `Not started: model ${typeof requested === 'string' ? shortenArgument(requested) : 'request'} is not allowed`;
  }

  if (call.status === 'error' || call.status === 'denied') {
    const attempt = phrases.to && argument ? attach(phrases.to, argument) : phrases.toAlone;
    return call.status === 'denied' ? `Did not ${attempt}` : `Failed to ${attempt}`;
  }

  // Not the past tense either: the command did not finish here, it is still going in the task
  // panel, so "Ran x" would report an outcome this row never saw.
  if (call.status === 'moved') {
    const command = call.input?.command;
    const moved = typeof command === 'string' ? shortenArgument(cleanCommand(command)) : '';
    return moved ? `Moved ${moved} to the background` : 'Moved a command to the background';
  }

  if (call.name === REQUEST_DIRECTORY_TOOL_NAME && call.status === 'done') {
    const outcome = parseDirectoryOutcome(call.input.outcome);
    if (outcome?.status === 'granted') {
      return argument ? grantedRowLabel(argument, outcome.linked) : 'Added a folder';
    }
    if (outcome?.status === 'already') return argument ? `Already shared ${argument}` : 'Folder already shared';
    if (outcome?.status === 'readable') return argument ? `Already readable ${argument}` : 'Folder already readable';
  }

  // The first question and, for a single one, what the user said: the row is the record.
  if (call.name === ASK_USER_TOOL_NAME && call.status === 'done') {
    const parsed = parseQuestions(call.input.questions);
    const outcome = parseOutcome(call.input.outcome);
    if ('questions' in parsed) {
      const head = `Asked: ${shortenArgument(parsed.questions[0].question)}`;
      if (outcome?.status === 'answered' && parsed.questions.length === 1) {
        const answer = outcome.answers[0];
        const said = [...(answer?.selected ?? []), ...(answer?.other ? [answer.other] : [])].join(', ');
        return `${head} - ${shortenArgument(said || 'no answer')}`;
      }
      if (outcome?.status === 'skipped') return `${head} - skipped`;
      if (outcome?.status === 'cancelled') return `${head} - cancelled`;
      return head;
    }
  }

  // Only on a call that succeeded: the tool writes it in the past tense as the thing it did, so
  // on a failure it would say the opposite of what happened. The failure paths above run first.
  if (call.label) return shortenArgument(call.label);

  return phrases.did && argument ? attach(phrases.did, argument) : phrases.didAlone;
}

/**
 * What a collapsed row names. A command is named by the agent's own description of it when there is
 * one ("Ran: Lists the changed files"), else by its program and subcommand; the expanded detail keeps
 * the full command.
 */
function rowArgument(call: ChatToolCall): string {
  if (isShellTool(call.name)) {
    const description = call.input?.description;
    if (typeof description === 'string' && description.trim()) return `: ${description.trim()}`;
    const command = call.input?.command;
    return typeof command === 'string' ? cleanCommand(command) : '';
  }
  const argument = summarizeInput(call);
  return call.name === 'skill' ? argument.replace(/^\//, '') : argument;
}

/** A description argument already carries its colon: "Ran" + ": Lists the changed files". */
function attach(phrase: string, argument: string): string {
  return argument.startsWith(':') ? `${phrase}${argument}` : withArgument(phrase, argument);
}

/**
 * A spawn refused only because the agent asked for a model the user has not allowed. Nothing
 * started and the agent is told to retry without it, so the row is muted rather than a failure.
 */
export function isModelRequestRefusal(call: ChatToolCall): boolean {
  return call.name === 'session_spawn' && call.status === 'error' && !!call.error?.startsWith(MODEL_REQUEST_REFUSED);
}

/** The status a row is drawn with; see isModelRequestRefusal. */
export function displayStatus(call: ChatToolCall): ChatToolStatus {
  return isModelRequestRefusal(call) ? 'done' : call.status;
}

/** Lines added and removed by the writes in a group, once there has been at least one. */
export interface DiffTotals {
  added: number;
  removed: number;
}

export interface ToolCallGroup {
  /** The first call's id - stable across the re-renders that settle the rest of the group. */
  id: string;
  calls: ChatToolCall[];
  label: string;
  /**
   * Beside `label` rather than inside it, because the label is what gets ellipsized: a run of
   * four clauses is longer than the row, and "+9 -2" at the end of it would be the first thing
   * to disappear and the last thing a reader wants to lose.
   */
  diffstat?: DiffTotals;
  status: ChatToolStatus;
}

/**
 * Rank used to pick the one status a collapsed group shows.
 *
 * 'awaiting-approval' outranks everything for the same reason it does in the sidebar: it is the
 * only state where the turn is waiting on the user. A failure outranks the successes beside it,
 * so a group never reads as fine because most of it was.
 */
const STATUS_RANK: Record<ChatToolStatus, number> = {
  'awaiting-approval': 6,
  error: 5,
  denied: 4,
  running: 3,
  // Under 'running', which is the point: a group holding one moved command and one still in the
  // foreground is a group that is still waiting on something.
  moved: 2,
  done: 1,
};

function groupStatus(calls: readonly ChatToolCall[]): ChatToolStatus {
  return calls.reduce<ChatToolStatus>(
    (worst, call) => (STATUS_RANK[displayStatus(call)] > STATUS_RANK[worst] ? displayStatus(call) : worst),
    'done'
  );
}

/** One stretch of a group that the phrase table can speak about in a single clause. */
interface ToolSegment {
  name: string;
  calls: ChatToolCall[];
}

/**
 * Whether a call may share a clause with its neighbours.
 *
 * A failure, a refusal and a call still at the gate never do. The `many` phrases are past-tense
 * counts - "Read 3 files" - so folding a failed read into one reports it as having happened,
 * which is the one thing a row must never do. Alone, each of those gets `toolRowLabel`, which
 * has the infinitive forms for exactly this.
 */
function sharesAClause(call: ChatToolCall): boolean {
  return call.status === 'done' || call.status === 'running';
}

/** Consecutive calls to one tool that read the same way, in the order the model made them. */
function toSegments(calls: readonly ChatToolCall[]): ToolSegment[] {
  const segments: ToolSegment[] = [];

  for (const call of calls) {
    const open = segments[segments.length - 1];
    const previous = open?.calls[open.calls.length - 1];
    const mergeable =
      open !== undefined &&
      previous !== undefined &&
      open.name === call.name &&
      ((sharesAClause(call) && sharesAClause(previous)) ||
        (isModelRequestRefusal(call) && isModelRequestRefusal(previous)));

    if (mergeable) open.calls.push(call);
    else segments.push({ name: call.name, calls: [call] });
  }

  return segments;
}

function segmentLabel(segment: ToolSegment): string {
  if (segment.calls.length === 1) return toolRowLabel(segment.calls[0]);
  if (isModelRequestRefusal(segment.calls[0])) {
    const asked = new Set(segment.calls.map(call => call.input.requested_model_id));
    return asked.size === 1
      ? `${toolRowLabel(segment.calls[0])} (${segment.calls.length} requests)`
      : `Not started: ${segment.calls.length} model requests were not allowed`;
  }
  const phrases = isWebToolCallId(segment.calls[0].id) ? webPhrasesFor(segment.name) : phrasesFor(segment.name);
  return phrases.many(segment.calls.length);
}

/**
 * Second and later clauses read as a list rather than as sentences of their own: "Ran 7
 * commands, edited ChatService.ts". Only the first character moves - what follows it is a path,
 * a command or a tool's own name, and none of those are this function's to recase.
 */
function continueSentence(text: string): string {
  return text.charAt(0).toLowerCase() + text.slice(1);
}

/**
 * What a set of calls changed, over the writes in it that LANDED.
 *
 * Undefined when none of them changed a file - which is also what a transcript written before
 * tool calls recorded their diffs gives, so those rows read exactly as they always did.
 */
export function diffTotals(calls: readonly ChatToolCall[]): DiffTotals | undefined {
  let added = 0;
  let removed = 0;
  let wrote = false;

  for (const call of calls) {
    for (const diff of call.diffs ?? (call.diff ? [call.diff] : [])) {
      wrote = true;
      added += diff.added;
      removed += diff.removed;
    }
  }

  return wrote ? { added, removed } : undefined;
}

/**
 * How many clauses one row may carry.
 *
 * The label has to name every call under it - a row that says less than it hides is not a
 * summary, it is a lid - so a group holds no more parts than its label can spell out. Four is
 * where the line stops reading as a sentence and starts reading as a list nobody finishes.
 */
const MAX_SEGMENTS = 4;

/**
 * Collapse a consecutive run of tool calls into one row apiece.
 *
 * Only CONSECUTIVE calls merge, across tools as well as within one: the order is what the model
 * did, and the row reads as the list of what it did in that order - "Ran 7 commands, edited
 * ChatService.ts +9 -2". Every word of that still comes from the phrase table; composing is
 * joining its clauses with commas, never writing new prose for them.
 *
 * Where a group STOPS, because an unbounded one would fold a two-hundred-round turn into a
 * single line and call that progress:
 *  - at a round boundary, which costs nothing here: the thread already draws one ToolCallList
 *    per round (MessageThread, over replyRounds.roundsOf), so a run never reaches this function
 *    spanning two. Prose between rounds is the narrative's own break and not ours to cross;
 *  - either side of a call waiting at the approval gate, which blocks the turn and must never
 *    be hidden inside a count - and the calls around it have already been answered, which is a
 *    different thing to say about them;
 *  - at MAX_SEGMENTS clauses, so the label never runs out of room to name what it covers.
 */
export function groupToolCalls(calls: readonly ChatToolCall[]): ToolCallGroup[] {
  const groups: ToolCallGroup[] = [];
  let pending: ToolSegment[] = [];

  const flush = () => {
    if (pending.length === 0) return;
    const members = pending.flatMap(segment => segment.calls);
    const clauses = pending.map((segment, index) =>
      index === 0 ? segmentLabel(segment) : continueSentence(segmentLabel(segment))
    );
    const totals = diffTotals(members);
    groups.push({
      id: members[0].id,
      calls: members,
      label: clauses.join(', '),
      ...(totals ? { diffstat: totals } : {}),
      status: groupStatus(members),
    });
    pending = [];
  };

  for (const segment of toSegments(calls)) {
    if (segment.calls[0].status === 'awaiting-approval') {
      flush();
      pending = [segment];
      flush();
      continue;
    }
    if (pending.length === MAX_SEGMENTS) flush();
    pending.push(segment);
  }
  flush();

  return groups;
}

/** Present tense for the status line, when one tool is the thing being waited on. */
export function activePhrase(name: string): string {
  return phrasesFor(name).active;
}

/** Whether the row's label wraps instead of cutting at one line: a grant that names its linked locations. */
export function rowLabelWraps(call: ChatToolCall): boolean {
  if (call.name !== REQUEST_DIRECTORY_TOOL_NAME || call.status !== 'done') return false;
  const outcome = parseDirectoryOutcome(call.input.outcome);
  return outcome?.status === 'granted' && (outcome.linked?.length ?? 0) > 0;
}
