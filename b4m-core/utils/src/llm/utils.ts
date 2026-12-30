import {
  type BoundEmbeddingModel,
  type EmbeddingRuntime,
  bindEmbeddingModel,
  embedOne,
} from '../embeddingProviders/runtime';
import { stripToolOutputMarker } from '../artifactParser';
import { assemblyTokenBuffer, CHARS_PER_TOKEN, MIN_ATTACHED_CONTENT_TOKEN_ALLOCATION } from './contextBudget';
import {
  attachmentTokenCounter,
  getSharedTokenizer,
  headWithinBudget,
  omitEmbeddedData,
} from './attachmentTokenBudget';
import {
  type AttachmentLakeAccess,
  type SessionQuestCursor,
  extractSnippetMeta,
  FORMAT_PROMPT_TEMPLATE,
  ICacheRepository,
  IChatHistoryItem,
  IChatHistoryItemDocument,
  IChatHistoryItemRepository,
  IFabFileChunkRepository,
  IFabFileDocument,
  IFabFileRepository,
  IMessage,
  isAudioMimeType,
  isChunkRebuildPending,
  isMediaOnlyMimeType,
  isGeminiModelId,
  isImageAttachment,
  isImageServeable,
  ISessionDocument,
  MessageContent,
  MessageContentObject,
  MessageContentText,
  MessageContentToolUse,
  ModelBackend,
  ModelInfo,
  OpenAIEmbeddingModel,
  SupportedEmbeddingModel,
  isUnlimitedHistory,
  resolveHistoryFetchLimit,
  formatChoicesBlock,
  MIN_REPLY_CHOICES,
  visibleReplyText,
  isPasswordProtectedPdfError,
  PASSWORD_PROTECTED_PDF_MESSAGE,
  QUEST_TIMEOUT_THRESHOLD_MS,
  SupportedFabFileMimeTypes,
  hasChunkContent,
} from '@bike4mind/common';
import { BaseStorage, detectURLs, fetchAndParseURL, hasURLs } from '@bike4mind/fab-pipeline';
import { getSettingsValue } from '../settings';
import { Logger } from '@bike4mind/observability';
import { ensureToolPairingIntegrity, isConverseBedrockModel } from '@bike4mind/llm-adapters';
import { getFileContent } from '../fabfile';
import { escapeRegex } from '../escapeRegex';
import { getCachedSignedUrl } from '../cachedSignedUrl';
import { BadRequestError, CorruptedFileError } from '../errors';
import { isAxiosError } from 'axios';
import { ITokenizer } from '../tokenCounting';
import { getFileType } from '../file';
const MAX_FILE_SIZE = 6000;
/** Cap on generated images surfaced to the model for editing (keeps the context note small). */
const MAX_RECENT_GENERATED_IMAGES = 6;
/** Chars of the originating prompt kept per generated image, for context without bloat. */
const RECENT_IMAGE_PROMPT_PREVIEW_CHARS = 120;
/**
 * quest.images also holds non-image generated artifacts (e.g. .xlsx); only these extensions are editable.
 * Keep in sync with GENERATED_IMAGE_KEY_RE (@bike4mind/common), what edit_image actually accepts.
 */
const EDITABLE_IMAGE_KEY_RE = /\.(jpe?g|png|webp|gif)$/i;
/**
 * Chunks per attached file that cosine retrieval feeds to the model. Three starved small embedders: a
 * chunk is the embedding model's context window less a 20% buffer (see SmartChunker), so three chunks
 * is roughly 69k chars on an 8192-token embedder but only 4.3k on a 512-token one, which answers a
 * question about a 200-row table from 43 rows without saying so.
 *
 * 10 is borrowed from rankChunksForFiles' topK default, but note the two caps differ in shape: that
 * one is global across every file in the search, this one is PER FILE, so a multi-file attachment can
 * yield more chunks here. What bounds the payload is the per-file character budget applied to these
 * results (maxChars in processFabFilesServer), not this count - and that budget now derives from the
 * model's input window rather than its output limit; see attachedContentExtractionBudget.
 *
 * Exported because it is also the DEPTH a score-distribution measurement has to inspect to be
 * measuring the served ranking. A copy of the number inside such a harness would let it and the
 * product drift silently.
 */
/** Stored on a file whose content read 404s; a later successful read clears it. */
const UNREADABLE_FILE_ERROR =
  'This file appears to be corrupted or may have been deleted. Please try uploading the file again.';

export const COSINE_SEARCH_TOP_K = 10;

/**
 * How much of one attached file the cosine scan will read, and in what size pages.
 *
 * Module constants rather than admin settings: unlike a data lake, an attachment is one file the
 * user picked this turn, so there is nothing for an operator to tune per environment. Keep the bound
 * well above COSINE_SEARCH_TOP_K: at or below it, a cut scan of a large file delivers as many chunks
 * as it read, so the caller's count comparison alone stops telling that apart from a whole small file
 * and the scan-truncation flag becomes the only thing carrying the distinction.
 */
const COSINE_SEARCH_MAX_CHUNKS_SCANNED = 2000;
const COSINE_SEARCH_CHUNK_PAGE_SIZE = 200;

// Emergency token limits for embedding generation
const EMBEDDING_TOKEN_LIMITS = {
  MAX_EMBEDDING_TOKENS: 8000, // Conservative limit under 8192
  CHUNK_OVERLAP: 100, // Overlap between chunks for continuity
};

// Context Management Constants
// The buffer and the attached-content floor live in ./contextBudget so the extraction stage can be
// checked against the same figures rather than a second copy of them.

/**
 * Share of the token budget given to knowledge/fab files when history + files overflow: 70% files,
 * 30% history. Users attach files expecting them used; history can be pruned more aggressively.
 * Applies only when history is unlimited; a windowed historyCount uses the floor from contextBudget.
 */
const KNOWLEDGE_FILE_TOKEN_ALLOCATION = 0.7;

/**
 * Retention priority for the two system messages this module injects itself, for
 * `options.systemMessagePriority`. Lower is kept first, so these sit behind everything a caller
 * assembles: both injectors PREPEND, which used to make them the only blocks guaranteed to survive a
 * budget squeeze while the caller's org and per-session prompts were dropped off the tail.
 *
 * 50 and 60 are deliberately clear of the caller's range. The caller-side table that has to stay
 * below them is SYSTEM_PROMPT_PRIORITY in @bike4mind/services (systemPromptSources.ts), which cannot
 * live here because utils must not import services; a test there pins the two ranges apart.
 *
 * The image prompt outranks the format prompt only because losing the format prompt costs styling,
 * whereas the image nudge is recoverable from the tool's own schema - see
 * includeImagePromptSystemMessage.
 */
export const IMAGE_PROMPT_PRIORITY = 50;
export const FORMAT_PROMPT_PRIORITY = 60;

/**
 * The two always-on blocks this function injects itself, downstream of the caller's own
 * systemPromptDetails assembly - so a caller reporting per-source token telemetry (see
 * ChatCompletionProcess) cannot see them without reading this list back off the return value.
 */
export const BUILDER_INJECTED_BLOCK_IDS = ['formatPrompt', 'imagePrompt'] as const;
export type BuilderInjectedBlockId = (typeof BUILDER_INJECTED_BLOCK_IDS)[number];

export interface BuilderInjectedBlock {
  id: BuilderInjectedBlockId;
  /** The exact string prepended, read back off the injected message - never re-derived. */
  content?: string;
  /** The gate let the injector run and it prepended a message. */
  injected: boolean;
  /** That message survived the system-token cap into the returned payload. */
  delivered: boolean;
  /** Why the injector did not run or declined, when `injected` is false. */
  reason?: 'mode_skipped' | 'setting_disabled' | 'not_triggered';
}

/**
 * Rounds the final safety pass may spend shrinking the payload. It has to re-measure between rounds
 * (see the pass for why one shot overshoots), and each round costs two real tokenizer calls, so this
 * bounds the work. Converges in one or two rounds in practice.
 */
const MAX_SAFETY_SHRINK_ROUNDS = 5;

/**
 * Appended to attached-file content that had to be cut to fit. Without it a CSV sliced mid-row reads
 * as a complete file: the model treats the last surviving row as the final row and answers about it
 * confidently, which is indistinguishable from a correct answer unless you already hold the file.
 * Counted against the budget like any other content, because it is really sent. This text is for the
 * model only - what later steps read to know a message was cut is processMessages' truncatedMessages.
 */
const CONTENT_TRUNCATION_NOTICE =
  '\n\n[Content truncated to fit the context window. This is NOT the end of the file - later content was ' +
  'not sent. Do not infer a total row, record, or section count, or a final row, from what is above.]';

/**
 * Prefixed onto a delivered attachment's own content in `assemble`, never added as a separate system
 * message: the system-message loop further down picks messages first-fit-with-break by budget, so a new
 * one there risks silently starving the `file.system` branch's own content on a marginal turn. Riding on
 * the content message itself means it lives or dies with what it is asserting, so it can never claim
 * content is present when `declareUndeliveredAttachments` has already dropped or replaced it.
 */
export const ATTACHMENT_DELIVERED_NOTICE = '[Attached file content included in this request:]\n\n';

export const ATTACHMENT_END_DELIMITER = '\n\n--- End of attached file content ---\n\n';

const withoutAttachmentEnd = (text: string): string =>
  text.endsWith(ATTACHMENT_END_DELIMITER) ? text.slice(0, -ATTACHMENT_END_DELIMITER.length) : text;

/**
 * Below this many tokens of a file, a slice is not worth sending. A few dozen characters of a CSV does
 * not read as a truncated file - it reads as no file, and the model says so confidently, which is the
 * silent wrong answer this whole area exists to prevent. Replacing the slice with a plain statement is
 * both smaller and honest.
 */
const MIN_USEFUL_ATTACHED_CONTENT_TOKENS = 200;

/**
 * Content is cut in three places, and only the assembly cut is this file's own budget arithmetic.
 * Extraction head-slices a file that exceeds its per-file budget, and vectorized retrieval hands back
 * the top-scoring chunks rather than the document. Both used to arrive at assembly looking complete,
 * so nothing marked them and the model described a fragment as the whole file - the same silent
 * retrieval failure this module exists to prevent, one stage earlier.
 *
 * Separate wordings because the shapes differ and saying the wrong one is its own defect: a head slice
 * really does stop partway, whereas excerpts are non-contiguous, so "later content was not sent" would
 * invite exactly the wrong inference about what is missing.
 */
const EXCERPT_NOTICE_PREFIX = '\n\n[The above are the most relevant excerpts from ';

const EXCERPT_NOTICE_TAIL =
  `, selected by similarity. They are in file ` +
  `order but are NOT the whole file and NOT contiguous - parts between them were not sent, and content after ` +
  `the last excerpt may exist. Do not describe this as the complete file, and do not infer a total row or ` +
  `section count, or a final row, from it.]`;

/**
 * Filenames are user-controlled and get interpolated into the app's own bracketed directive, so a
 * crafted name could close the bracket and append instructions to the one signal that stops the model
 * claiming it holds a complete file. Brackets, quotes and newlines go, and the length is bounded so
 * the assembled notice stays within the span upstreamNoticeIn will recognise.
 */
const MAX_NOTICE_FILENAME_CHARS = 100;
const sanitizeNoticeFileName = (fileName: string): string =>
  fileName
    .replace(/[[\]"\r\n]/g, ' ')
    .trim()
    .slice(0, MAX_NOTICE_FILENAME_CHARS);

// A name that is only brackets/quotes/newlines sanitizes to '', which would otherwise show the model an
// empty quoted name or break the line-anchored ATTACHMENT_NAME_HEADERS match.
const noticeFileName = (fileName: string): string => sanitizeNoticeFileName(fileName) || 'unnamed attachment';

// Placed next to a filename, never inside CONTENT_TRUNCATION_NOTICE: that notice is also used for
// URL-derived content with no filename at all, where this sentence would be nonsensical.
const FILENAME_DIGIT_NOTICE =
  '(Digits in the file name are part of the name, not a count of its rows, records, or sections.)';

const excerptNotice = (fileName: string): string =>
  `${EXCERPT_NOTICE_PREFIX}"${noticeFileName(fileName)}"${EXCERPT_NOTICE_TAIL}`;

const URL_TRUNCATION_NOTICE =
  '\n\n[Fetched page content truncated to fit the context window. This is NOT the end of the page - later ' +
  'content was not sent.]';

/**
 * The notice an upstream stage already attached, if any. Assembly's own cut slices the tail off and
 * would append the generic head-slice wording in its place - which is FALSE for excerpts: it would
 * tell the model the content simply stops here, the very inference the excerpt notice exists to block.
 * Every claim in an upstream notice survives a further cut, so the right move is to put the same one
 * back rather than overwrite it.
 *
 * Matched by prefix because the excerpt notice carries a filename. A file whose own text ends with
 * this sentence would be misread, but the only consequence is which true-either-way notice is
 * appended, so an exact-match guard is not worth the code.
 *
 * The content notice is recognised for the same reason, though no visible fragment of it is
 * reachable today: extraction appends it before assembly ever sees the message, so assembly can
 * re-cut an already-annotated message, but `truncateMessageContent` keeps at most 0.9 of the length
 * and a fragment long enough to read as a notice needs more than that. Holding it out makes the
 * invariant structural instead of a consequence of that 0.9.
 */
const externalNoticeIn = (text: string): string | null => {
  if (text.endsWith(URL_TRUNCATION_NOTICE)) return URL_TRUNCATION_NOTICE;
  if (!text.endsWith(EXCERPT_NOTICE_TAIL)) return null;
  const start = text.lastIndexOf(EXCERPT_NOTICE_PREFIX);
  if (start === -1) return null;
  const span = text.slice(start);
  // Bounded to prefix + a quoted, length-capped filename + the constant tail. A longer span means the
  // prefix matched inside the content itself - a pasted transcript of a previous answer, or a crafted
  // file - and holding that out of the cut would exempt most of the payload from truncation.
  const maxSpan = EXCERPT_NOTICE_PREFIX.length + MAX_NOTICE_FILENAME_CHARS + 2 + EXCERPT_NOTICE_TAIL.length;
  return span.length <= maxSpan ? span : null;
};

const upstreamNoticeIn = (text: string): string | null =>
  text.endsWith(CONTENT_TRUNCATION_NOTICE) ? CONTENT_TRUNCATION_NOTICE : externalNoticeIn(text);

/**
 * Messages built from a URL in the prompt rather than from an attached file. They reach assembly in
 * the same block as file content, so without this they get counted as attachments and the undelivered
 * note tells the model a file could not be included when no file was lost - or when none was attached
 * at all. Keyed by identity for the same reason cutContentMessages is: content cannot spoof it, and
 * the caller spreads these objects through without cloning them.
 */
const urlDerivedMessages = new WeakSet<IMessage>();

/**
 * Flat per-image token charge. Exact cost needs decoding the image (Anthropic ~ width*height/750;
 * OpenAI varies by detail level, low=85), so both the estimator and the real counter assume ~1600
 * ("normal"). They must use the same figure or converting an overage between the two units skews.
 */
const IMAGE_TOKEN_ESTIMATE = 1600;

/**
 * Block types a caller-supplied user-role message can deliver on its own. An allowlist rather than
 * a denylist, so a block type added to MessageContentTypes later is dropped loudly by the
 * classifier below instead of forwarded to a provider that rejects it.
 */
const DELIVERABLE_USER_BLOCK_TYPES = new Set<string>(['text']);

/** Bounded so building a log label never walks a multi-MB attachment. */
const ATTACHMENT_LABEL_SCAN_CHARS = 400;

/**
 * The attachment headers that carry a filename, anchored to a line start. Must stay in sync with the
 * message builders in processFabFilesServer: the single-file header, the multi-file `--- File N:`
 * blocks, and a vectorized file's `Data for` header. Anything else - notably URL-derived content,
 * which opens with the fetched page body - has no name to read and is labelled positionally.
 */
const ATTACHMENT_NAME_HEADERS = [
  /^Here is the content from the attached file "(.{1,120})" for context:$/gm,
  /^--- File \d+: (.{1,120}) ---$/gm,
  /^Data for (.{1,120}):$/gm,
];

const estimateTokenLength = (text: string): number => {
  // Rough estimate: ~3.5 chars per token for English text
  return Math.ceil(text.length / CHARS_PER_TOKEN);
};

// Array content is caller-controlled (extraContextMessages accepts z.array(z.any())), so a block can
// be null/undefined/not-an-object at runtime despite the static type; every caller here iterates raw
// message.content, so the null-safety has to live in this one shared helper rather than at each call site.
const isImageBlock = (obj: { type?: string } | null | undefined): boolean =>
  obj?.type === 'image' || obj?.type === 'image_url';

/**
 * Flattens a message's content to its text, skipping image blocks - their base64 payload is not text
 * and stringifying it would both mis-measure the message and put megabytes of data into any log line
 * built from this. Images are charged separately by estimateMessageTokens.
 *
 * Differs from calculateTotalTokenLength only in omitting the role string, so the two are still NOT
 * interchangeable: the squeeze check in buildAndSortMessages has to use this estimator on both sides
 * or the role overhead alone would report every attachment as squeezed.
 */
const messageContentText = (message: IMessage): string =>
  Array.isArray(message.content)
    ? message.content
        .filter(obj => !isImageBlock(obj))
        .map(obj => JSON.stringify(obj))
        .join('')
    : ((message.content as string) ?? '');

/**
 * Must charge images the same flat rate as calculateTotalTokenLength, so the two measures stay
 * comparable: stringifying base64 as text here would make an image-carrying turn read as millions of
 * tokens against a real count that charges a flat rate. The final safety pass divides one measure by the
 * other to convert its overage between them, so an image-carrying turn depends on these rates matching.
 */
const estimateMessageTokens = (message: IMessage): number => {
  const imageCount = Array.isArray(message.content) ? message.content.filter(isImageBlock).length : 0;
  return estimateTokenLength(messageContentText(message)) + imageCount * IMAGE_TOKEN_ESTIMATE;
};

const estimateMessagesTokens = (messages: IMessage[]): number =>
  messages.reduce((sum, message) => sum + estimateMessageTokens(message), 0);

/**
 * Rough per-quest token size, used only to choose the verbatim-window boundary
 * (which older turns to fold into contextSummary). Deliberately an estimate, not
 * the exact tokenizer: buildAndSortMessages still enforces the real budget with
 * the tokenizer downstream, so this only needs to be directionally right while
 * staying synchronous (no N async tokenizer calls over a long history). Mirrors
 * the fields the conversion below actually emits into the prompt.
 */
function estimateQuestTokenLength(
  item: {
    prompt?: string;
    replies?: string[];
    structuredReplies?: unknown[];
    toolResults?: unknown[];
    promptMeta?: { functionCalls?: RecordedFunctionCall[] };
    researchModeResults?: IChatHistoryItem['researchModeResults'];
  },
  disableToolReplay = false
): number {
  const parts: string[] = [item.prompt ?? ''];
  if (item.structuredReplies?.length) {
    parts.push(JSON.stringify(item.structuredReplies));
  } else {
    if (item.replies?.length) parts.push(item.replies.join('\n'));
    if (!item.replies?.some(r => !r.trim().startsWith('<think>'))) {
      parts.push(researchModeReplyText(item.researchModeResults));
    }
  }
  if (item.toolResults?.length) {
    parts.push(JSON.stringify(item.toolResults));
  }
  // Priority 2 replays these as tool_use/tool_result blocks, and the serialized parameters can
  // dwarf the text reply. Only counted when it will actually be taken (structuredReplies wins,
  // and a backend with replay disabled - Gemini - never takes this branch either, so its window
  // shouldn't shrink to make room for a payload it will never receive).
  if (!item.structuredReplies?.length && !disableToolReplay) {
    const toolCalls = replayableToolCalls(item.promptMeta?.functionCalls);
    if (toolCalls.length) parts.push(JSON.stringify(toolCalls));
  }
  return estimateTokenLength(parts.join('\n'));
}

/**
 * A Research Mode turn stores each configuration's answer in researchModeResults and leaves
 * `replies` empty (see ChatCompletionProcess), so history must read the answers from there or the
 * next turn sees the prior prompt as still unanswered. Every configuration shares one history, so
 * the successful answers are joined into a single assistant turn.
 */
function researchModeReplyText(results: IChatHistoryItem['researchModeResults']): string {
  const answers = (results ?? []).filter(r => r.success && r.response?.trim()).map(r => r.response!.trim());
  if (answers.length <= 1) return answers[0] ?? '';
  return answers.map((answer, i) => `[Response ${i + 1} of ${answers.length}]\n${answer}`).join('\n\n');
}

/**
 * The turn's non-thinking reply slots, in order. Slots follow the provider's content blocks, so a
 * turn that called tools holds the pre-tool preamble first and the final answer in a later slot.
 */
export function historyReplySlots(item: Pick<IChatHistoryItem, 'replies'>): string[] {
  const slots = (item.replies ?? []).filter((r: string) => !r.trim().startsWith('<think>'));
  // A lone slot passes through untouched so single-slot turns replay exactly as they always have.
  return slots.length > 1 ? slots.filter(r => r.trim()) : slots;
}

export const REPLY_SLOT_SEPARATOR = '\n\n';

/** The turn's text answer for history: every non-thinking reply slot, else its Research Mode answers. */
function historyTextReply(item: Pick<IChatHistoryItem, 'replies' | 'researchModeResults'>): string {
  return historyReplySlots(item).join(REPLY_SLOT_SEPARATOR) || researchModeReplyText(item.researchModeResults);
}

/**
 * A prompt the user stopped before the model produced anything replayable. Replaying it leaves a user
 * turn with no assistant turn, so the next prompt reads as two asks in a row and gets both answered.
 * A stop after some output keeps its turn, so partial work is still part of the history.
 */
export function isStoppedBeforeReply(
  item: Pick<IChatHistoryItem, 'status' | 'replies' | 'researchModeResults' | 'structuredReplies' | 'promptMeta'>
): boolean {
  return (
    item.status === 'stopped' &&
    !historyTextReply(item) &&
    !item.structuredReplies?.length &&
    replayableToolCalls(item.promptMeta?.functionCalls).length === 0
  );
}

/**
 * Another turn of the session that is still being generated. Replayed, its prompt (with no reply or
 * half of one) reads as the last thing asked, and the model answers it instead of the current turn.
 * A run that has stopped heartbeating (QUEST_TIMEOUT_THRESHOLD_MS, past which the timeout recovery
 * settles it) is dead rather than in flight, so it keeps its place in history.
 */
export function isTurnInFlight(
  item: Pick<IChatHistoryItem, 'status'> & { updatedAt?: Date | string | number },
  nowMs: number
): boolean {
  if (item.status !== 'running') return false;
  if (item.updatedAt === undefined) return true;
  return nowMs - new Date(item.updatedAt).getTime() <= QUEST_TIMEOUT_THRESHOLD_MS;
}

/**
 * Whether the history text ends with the turn's last visible slot, the only place a choices block
 * belongs. It does not when that slot opens with `<think>`, which `historyReplySlots` leaves out.
 */
function endsWithFinalVisibleReply(item: Pick<IChatHistoryItem, 'replies'>): boolean {
  const replies = item.replies ?? [];
  for (let i = replies.length - 1; i >= 0; i--) {
    if (visibleReplyText(replies[i])) return !replies[i].trim().startsWith('<think>');
  }
  return false;
}

/**
 * The turn's history text with its stored choices re-attached as a ```choices block. Finalize
 * strips the block from the stored reply, so without this the model sees its own earlier turns end
 * without one and drifts into omitting it. Model-facing only; the stored quest is never touched.
 */
function withStoredChoices(text: string, item: Pick<IChatHistoryItem, 'suggestedChoices'>): string {
  const options = item.suggestedChoices?.options;
  if (!text || !options || options.length < MIN_REPLY_CHOICES) return text;
  return text + formatChoicesBlock(options);
}

/** Stands in for a tool_result whose returnValue was never recorded; must not be empty. */
export const TOOL_RESULT_NOT_RECORDED = '[tool result not recorded]';

type RecordedFunctionCall = {
  id?: string;
  name?: string;
  parameters?: unknown;
  returnValue?: string;
  success?: boolean;
};

/** A recorded call complete enough to replay as a tool_use/tool_result pair. */
type ReplayableToolCall = RecordedFunctionCall & { id: string; name: string };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The recorded tool calls that can be replayed into Anthropic-valid message blocks, or an empty
 * list if this turn should fall back to its plain text reply instead.
 *
 * Both filters are load-bearing. An entry missing an id or name cannot form a valid pair, and
 * repeated ids are rejected outright, so those are dropped rather than emitted. Beyond that the
 * turn is only worth replaying if SOME call recorded a returnValue - see the call site for why
 * replaying result-less calls is worse than not replaying at all.
 */
function replayableToolCalls(functionCalls: RecordedFunctionCall[] | undefined): ReplayableToolCall[] {
  if (!functionCalls?.length) return [];

  const seenIds = new Set<string>();
  const replayable = functionCalls.filter((fc): fc is ReplayableToolCall => {
    if (!fc.id || !fc.name || seenIds.has(fc.id)) return false;
    seenIds.add(fc.id);
    return true;
  });

  return replayable.some(fc => fc.returnValue) ? replayable : [];
}

export type EmbeddingTokenCounter = (text: string) => Promise<number>;

/**
 * Counts with tiktoken under the embedding model's id (unknown ids fall back to cl100k_base, the
 * OpenAI embedding encoding). If tiktoken cannot load, the UTF-8 byte length is used: every
 * byte-level BPE token covers at least one byte, so it never undercounts. The chars/3.5 estimate
 * used for prompt budgeting is NOT safe here - dense markup and code run well under that ratio.
 */
const defaultEmbeddingTokenCounter =
  (model: string, logger: Logger): EmbeddingTokenCounter =>
  async text => {
    try {
      // The tokenizer is shared across requests; route its logs through this caller's logger.
      return await getSharedTokenizer(logger).countTokens(text, model, logger);
    } catch (error) {
      logger.warn(
        'Embedding token count fell back to UTF-8 byte length',
        error instanceof Error ? error.message : error
      );
      return new TextEncoder().encode(text).length;
    }
  };

/**
 * Halves `text` until every piece counts at most `maxTokens`, so no content is dropped. A split
 * never lands between the halves of a surrogate pair.
 */
async function splitToTokenBudget(
  text: string,
  maxTokens: number,
  countTokens: EmbeddingTokenCounter
): Promise<string[]> {
  if (text.length <= 1 || (await countTokens(text)) <= maxTokens) return [text];

  let middle = Math.floor(text.length / 2);
  const before = text.charCodeAt(middle - 1);
  if (before >= 0xd800 && before <= 0xdbff) middle += 1;

  const [head, tail] = await Promise.all([
    splitToTokenBudget(text.slice(0, middle), maxTokens, countTokens),
    splitToTokenBudget(text.slice(middle), maxTokens, countTokens),
  ]);
  return [...head, ...tail];
}

/**
 * Safely generate embeddings for text that might exceed token limits
 * Chunks large text and returns averaged embedding vector
 */
export async function generateSafeEmbedding(
  embeddingService: BoundEmbeddingModel,
  text: string,
  logger: Logger,
  countTokens: EmbeddingTokenCounter = defaultEmbeddingTokenCounter(embeddingService.model, logger)
): Promise<number[]> {
  const modelInfo = { contextWindow: embeddingService.maxInputTokens };
  const maxTokens = Math.min(modelInfo.contextWindow - 100, EMBEDDING_TOKEN_LIMITS.MAX_EMBEDDING_TOKENS);

  // The character window is only a first cut sized for typical prose; splitToTokenBudget then
  // re-counts each window and halves any that dense content pushed over the model's limit.
  const maxChunkLength = Math.floor(maxTokens * CHARS_PER_TOKEN);

  // Text over two windows would need more than 7 chars per token to fit one call, so skip counting
  // it whole: BPE is quadratic within an unbroken run, and only bounded windows get encoded then.
  const tokenCount = text.length > maxChunkLength * 2 ? undefined : await countTokens(text);
  const needsChunking = tokenCount === undefined || tokenCount > maxTokens;

  logger.info('Safe embedding generation', {
    textLength: text.length,
    tokenCount,
    maxTokens,
    needsChunking,
  });

  if (!needsChunking) {
    logger.info(`Using embedder ${embeddingService.model} `);
    return await embedOne(embeddingService, text);
  }

  // Text is too large - chunk it and average the embeddings
  logger.warn(
    `Text exceeds embedding token limit (${tokenCount ?? `${text.length} chars`} > ${maxTokens}), chunking...`
  );

  const chunks: string[] = [];

  // Create overlapping chunks
  for (let i = 0; i < text.length; i += maxChunkLength - EMBEDDING_TOKEN_LIMITS.CHUNK_OVERLAP) {
    const window = text.slice(i, i + maxChunkLength);
    if (window.trim().length === 0) continue;
    for (const piece of await splitToTokenBudget(window, maxTokens, countTokens)) {
      if (piece.trim().length > 0) chunks.push(piece);
    }
  }

  logger.info(`Created ${chunks.length} chunks for embedding`);

  const chunkEmbeddings: number[][] = [];
  for (let i = 0; i < chunks.length; i++) {
    try {
      const embedding = await embedOne(embeddingService, chunks[i]);
      chunkEmbeddings.push(embedding);
      logger.debug(`Generated embedding for chunk ${i + 1}/${chunks.length}`);
    } catch (error) {
      logger.error(`Failed to generate embedding for chunk ${i + 1}:`, error);
      // Skip failed chunks rather than failing entirely
      continue;
    }
  }

  if (chunkEmbeddings.length === 0) {
    throw new Error('Failed to generate embeddings for any chunks');
  }

  // Average the embeddings
  const embeddingDimension = chunkEmbeddings[0].length;
  const averagedEmbedding = new Array(embeddingDimension).fill(0);

  for (const embedding of chunkEmbeddings) {
    for (let i = 0; i < embeddingDimension; i++) {
      averagedEmbedding[i] += embedding[i];
    }
  }

  for (let i = 0; i < embeddingDimension; i++) {
    averagedEmbedding[i] /= chunkEmbeddings.length;
  }

  logger.info(`Successfully generated averaged embedding from ${chunkEmbeddings.length} chunks`);
  return averagedEmbedding;
}

/**
 * Quests between one history-window start and the next once a session outgrows its limit. A window
 * that slid by one quest per turn changed the head of the conversation on every request, so the
 * provider's prompt cache (prefix-based) never matched past the system prompt. Stepping the start
 * keeps the prefix byte-identical for STEP turns at a time.
 */
export const HISTORY_WINDOW_STEP = 10;

/**
 * The step a window may actually use. Capped at half the limit: at limit 10 and step 10 the window
 * would collapse to a single quest right after each step, which is no history at all for a
 * small-context model.
 */
export function historyWindowStep(limit: number, step: number = HISTORY_WINDOW_STEP): number {
  return Math.min(step, Math.max(1, Math.floor(limit / 2)));
}

/**
 * Index (0-based, oldest first) of the first prior quest in the history window, given the number of
 * quests before the current turn and the window `limit`. The window is quests [start, priorQuestCount):
 * never longer than `limit`, and `start` only moves every `step` quests.
 */
export function resolveHistoryWindowStart(
  priorQuestCount: number,
  limit: number,
  step: number = HISTORY_WINDOW_STEP
): number {
  if (priorQuestCount <= limit) return 0;
  const effectiveStep = historyWindowStep(limit, step);
  return Math.ceil((priorQuestCount - limit) / effectiveStep) * effectiveStep;
}

/** One replayed turn's prompt message and the tools that turn offered (absent on older quests) and called. */
export type HistoryToolTurn = { prompt: IMessage; offeredTools?: string[]; calledTools: string[] };

/**
 * Return the previous messages from the database, and the total number of previous messages.
 *
 * `historyCount` is a window in quests: null means the default page size, 0 or below means no
 * history at all, and UNLIMITED_HISTORY_COUNT means no window (which still pages, since the
 * fetch needs some limit).
 */
export async function fetchAndProcessPreviousMessages(
  session: ISessionDocument,
  historyCount: number | null = null,
  {
    db,
    verbatimTokenBudget,
    excludeCurrentPrompt = false,
    currentQuest,
    model,
    includeReplyChoices = false,
  }: {
    db: {
      // countBySessionId is optional so a caller with a minimal repository keeps the newest-N window.
      quests: Pick<IChatHistoryItemRepository, 'getMostRecentChatHistory'> &
        Partial<Pick<IChatHistoryItemRepository, 'countBySessionId'>>;
    };
    /**
     * When set, keep only the newest turns whose estimated size fits this many
     * tokens verbatim; older turns are excluded from the window (and reported via
     * excludedOlderQuestCount) so ContextSummarizationFeature can fold them into
     * contextSummary. Omit to keep the legacy count-only behavior.
     */
    verbatimTokenBudget?: number;
    /**
     * Drop the newest quest - the turn being processed - even when it is the only one in the
     * window. History normally pops it, but a session's first turn used to be exempt, so its
     * prompt reached the model both as history and as the current user message. Callers whose
     * contract is a bare completion (API promptMode raw) set this to get the message exactly once.
     */
    excludeCurrentPrompt?: boolean;
    /**
     * The current turn's position. The query stops there before applying the history limit, and
     * running siblings are omitted from replay. Older callers can omit this and use the newest row
     * as the current turn.
     */
    currentQuest?: { id: string; timestamp?: Date };
    /**
     * The model this history is being fetched for. Used to decide whether Priority 2
     * tool-pairing reconstruction is safe for the TARGET backend - currently, Gemini is
     * excluded (falls through to the Priority 3 text-only reply) because
     * PromptMetaFunctionCallSchema never persists thought_signature, so every replayed
     * tool_use call reaches Gemini without one, which its own formatter warns "may cause
     * a 400 error with Gemini 3 Pro". Revisit once thought_signature is persisted.
     *
     * Deliberately taken as the model id rather than a caller-computed boolean: the prior
     * design made this an opt-out flag, and a second caller went live without ever
     * setting it. Pass the model here and this stays correct
     * automatically for every caller instead of depending on each one remembering to opt in.
     */
    model?: string;
    /**
     * Re-attach each turn's stored `suggestedChoices` to its assistant text as a choices block.
     * Set only when REPLY_CHOICES_GUIDANCE was requested this turn (ChatCompletionProcess
     * `replyChoicesOffered`). That does not guarantee the model actually saw the guidance this
     * turn - the system-prompt budget can still evict it (see systemPromptSources.ts) - so history
     * can demonstrate a format offered but not delivered on the current request.
     */
    includeReplyChoices?: boolean;
  }
): Promise<
  [
    IMessage[],
    number,
    {
      cacheHit?: boolean;
      fetchTime?: number;
      itemCount?: number;
      oldestIncludedQuestId?: string | null;
      /**
       * Older turns verbatimTokenBudget leaves out of the window (0 when none). Reported before the
       * cache-grid snap, so the snap cannot hide token pressure from summarization.
       */
      excludedOlderQuestCount?: number;
      /** Recently generated images (bare storage keys + originating prompt), newest first. */
      recentGeneratedImages?: { key: string; prompt: string }[];
      /**
       * Image jobs recent turns started (chat's image tools run on the job engine), newest first. Only ids: a job's
       * output file is known once it settles, so ChatCompletionProcess resolves them owner-scoped at prompt time.
       */
      recentImageJobs?: { jobId: string; prompt: string }[];
      /**
       * Names of tools actually invoked across the returned window, read straight off each
       * turn's `promptMeta.functionCalls` rather than the reconstructed IMessage history. Priority
       * 1 (`structuredReplies`) still never fires (nothing writes that field); Priority 2 now does
       * fire once a backend records `returnValue` - but a Gemini `model` still skips it (see the
       * `model` param below), so scanning `convertedMessages` would still miss a prior tool call
       * for Gemini. This reads the raw field instead, at no extra DB cost since chatHistoryItems is
       * already in hand.
       */
      priorToolNames?: string[];
      /**
       * Per replayed turn: its prompt message (the same object as in the returned messages) with the
       * tools that turn offered and called. Lets deferred tool loading re-add tools where they first
       * appeared instead of re-writing the history.
       */
      toolTurns?: HistoryToolTurn[];
    },
  ]
> {
  // Unlimited is negative, so it has to be recognised before the no-history check below.
  if (!isUnlimitedHistory(historyCount) && historyCount !== null && historyCount <= 0) {
    return [[], 0, { cacheHit: false }];
  }

  let cursor: SessionQuestCursor | undefined;
  if (currentQuest) {
    const { id, timestamp } = currentQuest;
    if (!(timestamp instanceof Date) || !Number.isFinite(timestamp.getTime())) {
      Logger.globalInstance.warn('Skipping chat history for a turn without a valid timestamp', {
        sessionId: session.id,
        questId: id,
      });
      return [[], 0, { cacheHit: false }];
    }
    cursor = { id, timestamp };
  }

  const limit = resolveHistoryFetchLimit(historyCount);
  const disableToolReplay = !!model && isGeminiModelId(model);

  // Fetch one extra row for the current prompt. The cursor bounds the query before it takes the page.
  const startTime = Date.now();
  const chatHistoryItems = cursor
    ? await db.quests.getMostRecentChatHistory(session.id, limit + 1, cursor)
    : await db.quests.getMostRecentChatHistory(session.id, limit + 1);
  const fetchTime = Date.now() - startTime;

  // Cache-performance telemetry (fetch under 50ms treated as a cache hit).
  const cacheIndicator = fetchTime < 50 ? 'CACHE_HIT' : 'CACHE_MISS';
  Logger.globalInstance.log(
    `⚡ Message History ${cacheIndicator}: ${fetchTime}ms for session ${session.id.slice(-8)} (${
      chatHistoryItems.length
    } items)`
  );

  // limit + 1 back means the session holds at least `limit` prior quests, the only case where the
  // window can need aligning (see below). Read before the pop; shorter sessions skip the count query.
  const mayExceedWindow = chatHistoryItems.length > limit;

  chatHistoryItems.reverse();

  // Preserve the first prompt when it is this turn's own prompt and the caller wants it included.
  const currentIndex = cursor ? chatHistoryItems.findIndex(item => item.id === cursor.id) : chatHistoryItems.length - 1;
  const keptCurrentPrompt =
    currentIndex === 0 && chatHistoryItems.length === 1 && !excludeCurrentPrompt ? chatHistoryItems[0] : undefined;
  if (currentIndex >= 0 && !keptCurrentPrompt) {
    chatHistoryItems.splice(currentIndex, 1);
  }
  // A deleted current turn leaves a full page of prior turns, including the extra row we reserved.
  if (chatHistoryItems.length > limit) {
    chatHistoryItems.shift();
  }

  // Past `limit` quests the newest-N window would drop the oldest quest every turn, changing the head
  // of the prompt each time and defeating the provider's prefix cache. Align its start to a step
  // boundary instead (see resolveHistoryWindowStart). The aligned window is never longer than `limit`,
  // so it lies inside the quests already fetched and costs no second fetch.
  //
  // A caller who asked for unlimited history wants every turn, so alignment is skipped for it - the
  // fetch page would otherwise cap that choice at a fraction of itself. The token-budget trim below
  // uses the same anchor, so it is skipped for unlimited history too.
  let windowStartIndex: number | null = null;
  if (!isUnlimitedHistory(historyCount) && (mayExceedWindow || verbatimTokenBudget) && db.quests.countBySessionId) {
    // The count only improves cache locality; a transient failure must not fail the whole turn.
    // Without it the window keeps the pre-alignment newest-N shape.
    let questCount: number | null = null;
    try {
      questCount = cursor
        ? await db.quests.countBySessionId(session.id, cursor)
        : await db.quests.countBySessionId(session.id);
    } catch (error) {
      Logger.globalInstance.warn('History quest count failed; keeping the unaligned window', {
        sessionId: session.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }

    if (questCount !== null) {
      // Only the unbounded legacy count includes the current turn. Floor it at what was fetched
      // in case a concurrent write made the two reads disagree.
      const priorQuestCount = Math.max(questCount - (cursor ? 0 : 1), chatHistoryItems.length);
      const windowStart = resolveHistoryWindowStart(priorQuestCount, limit);
      windowStartIndex = priorQuestCount - chatHistoryItems.length;
      const dropCount = Math.min(Math.max(windowStart - windowStartIndex, 0), chatHistoryItems.length - 1);
      if (dropCount > 0) {
        chatHistoryItems.splice(0, dropCount);
        windowStartIndex += dropCount;
      }
    }
  }

  // Filter out messages already covered by contextSummary.
  // MongoDB ObjectIds are time-ordered; string comparison gives correct temporal ordering.
  if (session.contextSummaryUpToQuestId) {
    const boundary = session.contextSummaryUpToQuestId;
    const filtered = chatHistoryItems.filter(item => item.id > boundary);
    if (windowStartIndex !== null) windowStartIndex += chatHistoryItems.length - filtered.length;
    chatHistoryItems.splice(0, chatHistoryItems.length, ...filtered);
  }

  // Token-bound the verbatim window: keep the newest turns whose cumulative
  // estimated size fits verbatimTokenBudget and drop the older ones, so they fall
  // outside the window and can be folded into contextSummary. The most recent turn
  // is always kept even if it alone exceeds the budget. This is what lets a heavy
  // session with FEW messages still compact (the count window alone would keep
  // everything and leave nothing to summarize). buildAndSortMessages still applies
  // the exact-tokenizer budget downstream; this only chooses the summary boundary.
  let excludedOlderQuestCount = 0;
  if (verbatimTokenBudget && verbatimTokenBudget > 0 && chatHistoryItems.length > 1) {
    let usedTokens = 0;
    let keepFromIndex = 0;
    for (let i = chatHistoryItems.length - 1; i >= 0; i--) {
      usedTokens += estimateQuestTokenLength(chatHistoryItems[i], disableToolReplay);
      // Never drop the most recent turn (i === length-1), even if oversized.
      if (usedTokens > verbatimTokenBudget && i < chatHistoryItems.length - 1) {
        keepFromIndex = i + 1;
        break;
      }
    }
    if (keepFromIndex > 0) {
      // Snap the window start to the same step grid the count window uses. The budget is sized from
      // this turn's message and tool list, so it moves every turn; left unaligned, this trim slides
      // the window start one quest per turn and busts the cache in exactly the long sessions the
      // alignment above exists for. Prefer the next grid point at or above the trim, so the window
      // never holds more than the budget estimated; fall back to the one below only when stepping up
      // would drop the newest turn (the end of the window is fixed at the newest quest). When the
      // point below drops nothing either, keep the raw trim: the summarizer folds only quests older
      // than oldestIncludedQuestId, so a window left whole would re-fire summarization every turn
      // without compacting anything.
      const rawTrim = keepFromIndex;
      if (windowStartIndex !== null) {
        const step = historyWindowStep(limit);
        const absoluteStart = windowStartIndex + rawTrim;
        const snappedUp = Math.ceil(absoluteStart / step) * step - windowStartIndex;
        const snappedDown = Math.floor(absoluteStart / step) * step - windowStartIndex;
        keepFromIndex = snappedUp <= chatHistoryItems.length - 1 ? snappedUp : snappedDown > 0 ? snappedDown : rawTrim;
      }
      // Never report less than the pre-snap trim: a 0 here reads downstream as "no token pressure".
      excludedOlderQuestCount = Math.max(rawTrim, keepFromIndex);
      chatHistoryItems.splice(0, keepFromIndex);
    }
  }

  const oldestIncludedQuestId = chatHistoryItems[0]?.id ?? null;

  // Keep the summary boundary at the start of the chosen window even when its first turn is skipped in replay.
  if (cursor) {
    const nowMs = Date.now();
    const settled = chatHistoryItems.filter(item => item === keptCurrentPrompt || !isTurnInFlight(item, nowMs));
    chatHistoryItems.splice(0, chatHistoryItems.length, ...settled);
  }

  // Convert to IMessage format with tool pairing reconstruction.
  const toolTurns: HistoryToolTurn[] = [];
  const convertedMessages = chatHistoryItems.reduce((acc, cur) => {
    if (isStoppedBeforeReply(cur)) return acc;
    if (cur.prompt) {
      const prompt: IMessage = { role: 'user', content: cur.prompt };
      acc.push(prompt);
      // The kept current prompt is this turn, not a replayed one: its offeredTools is still the
      // schema's empty default, which would read as a first turn that offered no tools.
      if (cur !== keptCurrentPrompt) {
        toolTurns.push({
          prompt,
          offeredTools: cur.promptMeta?.offeredTools,
          calledTools: (cur.promptMeta?.functionCalls ?? [])
            .map(fc => fc.name)
            .filter((name): name is string => Boolean(name)),
        });
      }
    }

    const toolCalls = replayableToolCalls(cur.promptMeta?.functionCalls);

    // Priority 1: Use structuredReplies if available (new field for complete tool context)
    if (cur.structuredReplies && cur.structuredReplies.length > 0) {
      for (const structuredReply of cur.structuredReplies) {
        acc.push({
          role: 'assistant',
          content: structuredReply.content,
        });
      }
      if (cur.toolResults && cur.toolResults.length > 0) {
        acc.push({
          role: 'user',
          content: cur.toolResults.map(tr => ({
            type: 'tool_result' as const,
            tool_use_id: tr.tool_use_id,
            content: tr.content,
            is_error: tr.is_error,
          })),
        });
      }
    }
    // Priority 2: reconstruct tool_use/tool_result pairs from promptMeta.functionCalls when
    // structuredReplies is absent (older turns, and any writer that does not populate it).
    //
    // Requires at least one recorded returnValue. A call with an id but no result carries no
    // information the model can use, and replaying it would cost the turn its real text reply:
    // this branch and Priority 3 are mutually exclusive, so entering here on result-less calls
    // replaces a genuine answer with a list of tool invocations and empty outcomes.
    else if (toolCalls.length > 0 && !disableToolReplay) {
      // On a multi-slot turn the first slot is the pre-tool preamble and the rest came after the
      // tool results, so the answer is replayed after them rather than ahead of the tool_use blocks.
      const slots = historyReplySlots(cur);
      const textReply = slots.length > 1 ? slots[0] : historyTextReply(cur);
      const finalAnswer = slots.slice(1).join(REPLY_SLOT_SEPARATOR);

      // Build assistant message with text + tool_use blocks
      const assistantContent: MessageContentObject[] = [];

      if (textReply) {
        // No choices block here: this text precedes the tool_use parts, so it would teach the model
        // to offer choices before calling a tool.
        assistantContent.push({
          type: 'text',
          text: stripToolOutputMarker(textReply),
        } as MessageContentText);
      }

      for (const fc of toolCalls) {
        assistantContent.push({
          type: 'tool_use',
          id: fc.id,
          name: fc.name,
          // Anthropic requires an object here; parameters is Mixed, so a scalar can reach us.
          input: isPlainObject(fc.parameters) ? fc.parameters : {},
        } as MessageContentToolUse);
      }

      acc.push({ role: 'assistant', content: assistantContent });

      // One tool_result per tool_use, same order, ids 1:1 - Anthropic rejects an unpaired block.
      // returnValue is not always recorded, so fall back to a marker rather than an empty
      // string, which the API rejects outright.
      acc.push({
        role: 'user',
        content: toolCalls.map(fc => ({
          type: 'tool_result' as const,
          tool_use_id: fc.id,
          content: fc.returnValue || (fc.success === false ? 'Tool execution failed' : TOOL_RESULT_NOT_RECORDED),
          is_error: fc.success === false,
        })),
      });

      if (finalAnswer) {
        const text = stripToolOutputMarker(finalAnswer);
        const reattach = includeReplyChoices && endsWithFinalVisibleReply(cur);
        acc.push({ role: 'assistant', content: reattach ? withStoredChoices(text, cur) : text });
      }
    }
    // Priority 3: Legacy fallback - text-only replies
    else {
      const textReply = historyTextReply(cur);
      if (textReply) {
        const text = stripToolOutputMarker(textReply);
        const reattach = includeReplyChoices && endsWithFinalVisibleReply(cur);
        acc.push({ role: 'assistant', content: reattach ? withStoredChoices(text, cur) : text });
      }
    }

    return acc;
  }, new Array<IMessage>());

  const { recentGeneratedImages, recentImageJobs } = collectRecentGeneratedImages(chatHistoryItems);

  // Real tool-usage signal for this window - see the field's own doc comment above for why the
  // reconstructed message history cannot answer "was this tool used earlier in the conversation".
  const priorToolNames = chatHistoryItems
    .flatMap(item => (item.promptMeta?.functionCalls ?? []).map(fc => fc.name))
    .filter((name): name is string => Boolean(name));

  return [
    convertedMessages,
    chatHistoryItems.length,
    {
      cacheHit: fetchTime < 50,
      fetchTime,
      itemCount: chatHistoryItems.length,
      oldestIncludedQuestId,
      excludedOlderQuestCount,
      recentGeneratedImages,
      recentImageJobs,
      priorToolNames,
      toolTurns,
    },
  ];
}

type RecentGeneratedImages = {
  recentGeneratedImages: { key: string; prompt: string }[];
  recentImageJobs: { jobId: string; prompt: string }[];
};

/**
 * Recently generated images, so a follow-up turn can edit or animate them ("make it cartoonish"). Legacy
 * in-process images persist as bare storage keys in quest.images with no fabFile record; image jobs persist as
 * job refs on quest.generationJobs (the caller resolves them to file ids). Newest first, each capped, and keys
 * filtered to actual image files (quest.images can also hold .xlsx/other generated artifacts). `chatHistoryItems`
 * is chronological. Shared by the chat path (fetchAndProcessPreviousMessages) and the agent path
 * (fetchAgentRecentGeneratedImages), so both notes list the same images.
 */
function collectRecentGeneratedImages(chatHistoryItems: readonly IChatHistoryItemDocument[]): RecentGeneratedImages {
  const recentGeneratedImages: { key: string; prompt: string }[] = [];
  for (let i = chatHistoryItems.length - 1; i >= 0 && recentGeneratedImages.length < MAX_RECENT_GENERATED_IMAGES; i--) {
    const item = chatHistoryItems[i];
    if (!Array.isArray(item.images) || item.images.length === 0) continue;
    const prompt = (item.prompt ?? '').slice(0, RECENT_IMAGE_PROMPT_PREVIEW_CHARS);
    for (const key of item.images) {
      if (recentGeneratedImages.length >= MAX_RECENT_GENERATED_IMAGES) break;
      if (typeof key === 'string' && EDITABLE_IMAGE_KEY_RE.test(key)) {
        recentGeneratedImages.push({ key, prompt });
      }
    }
  }

  const recentImageJobs: { jobId: string; prompt: string }[] = [];
  for (let i = chatHistoryItems.length - 1; i >= 0 && recentImageJobs.length < MAX_RECENT_GENERATED_IMAGES; i--) {
    const item = chatHistoryItems[i];
    const imageJobIds = (item.generationJobs ?? []).filter(ref => ref.kind === 'image').map(ref => ref.id);
    if (imageJobIds.length === 0) continue;
    const prompt = (item.prompt ?? '').slice(0, RECENT_IMAGE_PROMPT_PREVIEW_CHARS);
    for (const jobId of imageJobIds) {
      if (recentImageJobs.length >= MAX_RECENT_GENERATED_IMAGES) break;
      recentImageJobs.push({ jobId, prompt });
    }
  }
  return { recentGeneratedImages, recentImageJobs };
}

/**
 * The agent path's recently generated images (see collectRecentGeneratedImages), read over the same window as
 * fetchAgentConversationHistory. The agent run seeds text-only history, so without this its model has no handle
 * on an image an earlier turn generated and cannot edit it.
 */
export async function fetchAgentRecentGeneratedImages(
  session: Pick<ISessionDocument, 'id'>,
  questCount: number,
  { db }: { db: { quests: Pick<IChatHistoryItemRepository, 'getMostRecentChatHistory'> } }
): Promise<RecentGeneratedImages> {
  if (questCount <= 0) return { recentGeneratedImages: [], recentImageJobs: [] };
  const chatHistoryItems = await db.quests.getMostRecentChatHistory(session.id, questCount);
  // getMostRecentChatHistory returns newest-first; flip to chronological order.
  return collectRecentGeneratedImages([...chatHistoryItems].reverse());
}

/**
 * Load recent session history as plain user/assistant text turns for seeding an agent run
 * (`ReActAgent` `previousMessages`).
 *
 * Distinct from `fetchAndProcessPreviousMessages` on two points that matter for the agent path:
 *  1. It does NOT pop the most-recent item. The agent executor does not persist the current user
 *     message as a Quest before running, so the latest stored quest IS the prior turn (the one
 *     containing the follow-up question) and must be kept.
 *  2. It returns text-only turns and skips tool_use/tool_result blocks. The agent appends the
 *     current query as a user message directly after these, with no `buildAndSortMessages`
 *     post-processing, so emitting structured/tool messages here risks dangling tool_result
 *     sequences that the provider rejects. Turns do NOT strictly alternate: a quest whose
 *     only reply is a thinking block yields a user turn with no following assistant, so two user
 *     turns can land in a row (and the sequence may end on a user turn, adjacent to the agent's
 *     appended query). Backends collapse consecutive same-role messages before dispatch (e.g.
 *     `AnthropicBackend.filterRelevantMessages`), so this is benign for seeding context.
 */
export async function fetchAgentConversationHistory(
  session: ISessionDocument,
  questCount: number,
  {
    db,
  }: {
    db: {
      quests: Pick<IChatHistoryItemRepository, 'getMostRecentChatHistory'>;
    };
  }
): Promise<Array<{ role: 'user' | 'assistant'; content: string }>> {
  if (questCount <= 0) return [];

  const chatHistoryItems = await db.quests.getMostRecentChatHistory(session.id, questCount);
  // getMostRecentChatHistory returns newest-first; flip to chronological order.
  chatHistoryItems.reverse();

  // Drop turns already folded into a context summary (same boundary the chat path applies).
  // MongoDB ObjectIds are time-ordered, so string comparison gives correct temporal ordering.
  const items = session.contextSummaryUpToQuestId
    ? chatHistoryItems.filter(item => item.id > session.contextSummaryUpToQuestId!)
    : chatHistoryItems;

  return items.reduce((acc, cur) => {
    if (isStoppedBeforeReply(cur)) return acc;
    if (cur.prompt) acc.push({ role: 'user', content: cur.prompt });
    // Same text-only fallback as fetchAndProcessPreviousMessages, so the agent sees the actual
    // answer (including Research Mode answers), not internal thoughts.
    const textReply = historyTextReply(cur);
    if (textReply) acc.push({ role: 'assistant', content: stripToolOutputMarker(textReply) });
    return acc;
  }, new Array<{ role: 'user' | 'assistant'; content: string }>());
}

/**
 * Resolves attachment ids to documents, and reports the ones it could NOT resolve. The missing set
 * is the point: `getAccessibleFiles` applies a permission scope and simply omits what it rejects, so
 * an id dropped by the scope filter or by a delete/upload race used to leave no trace anywhere - the
 * turn ran as though the file had never been attached (#2228). Callers report `missingIds` through
 * the same channel as the per-file notices rather than inferring the drop from a shorter array.
 */
export async function fetchAndConvertFabFiles(
  fabFileIds: string[],
  { scope, lakeAccess }: { scope: Record<string, unknown>; lakeAccess?: AttachmentLakeAccess },
  {
    db,
    storage,
    logger,
  }: {
    db: {
      fabfiles: Pick<IFabFileRepository, 'getAccessibleFiles'>;
      caches: ICacheRepository;
    };
    storage: BaseStorage;
    logger?: Logger;
  }
): Promise<{ files: IFabFileDocument[]; missingIds: string[] }> {
  const fabFiles = await db.fabfiles.getAccessibleFiles(fabFileIds, scope, lakeAccess);

  const files: IFabFileDocument[] = await Promise.all(
    fabFiles.map(async (file: any) => {
      return {
        ...file,
        userId: file.userId.toString(),
      };
    })
  );

  const returnedIds = new Set(files.map(file => String(file.id)));
  const missingIds = Array.from(new Set(fabFileIds)).filter(id => !returnedIds.has(String(id)));
  if (missingIds.length > 0) {
    logger?.warn(
      `[fetchAndConvertFabFiles] ${missingIds.length} of ${fabFileIds.length} requested file id(s) were not returned ` +
        `by getAccessibleFiles and contribute nothing to this turn: ${missingIds.join(', ')}`
    );
  }

  return { files, missingIds };
}

export { getCachedSignedUrl };

// When estimateOnly=false this uses the WASM tiktoken encoder for accurate counts (fast since
// tiktoken v1.0.21+). Reuse the tokenizer's encoder cache across requests (singleton) to avoid
// repeated WASM instantiation.
export async function calculateTotalTokenLength(
  messages: IMessage[],
  { estimateOnly = false, tokenizer }: { estimateOnly?: boolean; tokenizer: ITokenizer }
): Promise<number> {
  let concatenatedContent = '';
  let imageTokenCount = 0;

  messages.forEach(message => {
    concatenatedContent += message.role;

    if (Array.isArray(message.content)) {
      message.content.forEach((obj: any) => {
        if (isImageBlock(obj)) {
          // Both Anthropic ('image') and OpenAI ('image_url'). CRITICAL: without this branch, base64
          // image data would be JSON.stringify'd and counted as text, causing massive overflow (e.g.
          // 2.7M tokens). estimateMessageTokens charges the same rate for the same reason.
          imageTokenCount += IMAGE_TOKEN_ESTIMATE;
        } else {
          concatenatedContent += JSON.stringify(obj);
        }
      });
    } else {
      concatenatedContent += message.content || '';
    }
  });

  // Encode the concatenated content only once
  const textTokens = estimateOnly
    ? estimateTokenLength(concatenatedContent)
    : await tokenizer.countTokens(concatenatedContent);
  return textTokens + imageTokenCount;
}

interface UrlArrays {
  imageUrls: string[];
  nonImageUrls: string[];
}

function separateUrls(urls: string[]): UrlArrays {
  const imageExtensions = ['.jpg', '.jpeg', '.png', '.gif', '.bmp', '.webp'];
  const imageUrls = urls.filter(url => {
    const lowercaseUrl = url.toLowerCase();
    return imageExtensions.some(ext => lowercaseUrl.endsWith(ext));
  });
  const nonImageUrls = urls.filter(url => !imageExtensions.some(ext => url.toLowerCase().endsWith(ext)));
  return { imageUrls, nonImageUrls };
}

/**
 * Sanitize URL for logging by removing sensitive query parameters.
 * This prevents leaking tokens, API keys, or session IDs in logs.
 */
function sanitizeUrlForLogging(url: string): string {
  try {
    const parsed = new URL(url);
    const sensitiveParams = [
      'token',
      'key',
      'api_key',
      'apikey',
      'secret',
      'password',
      'session',
      'auth',
      'access_token',
    ];
    sensitiveParams.forEach(param => {
      if (parsed.searchParams.has(param)) {
        parsed.searchParams.set(param, '[REDACTED]');
      }
    });
    return parsed.toString();
  } catch {
    // If URL parsing fails, return truncated URL
    return url.substring(0, 100) + (url.length > 100 ? '...' : '');
  }
}

export async function processUrlsFromPrompt(
  userPrompt: string,
  maxContentBuffer: number,
  userId: string,
  sendStatusUpdate: (status: string) => Promise<void>,
  logger: Logger,
  options: { verbose: boolean } = { verbose: false }
): Promise<{ userMessages: IMessage[]; remainingPrompt: string }> {
  // Early return guard - check for URLs before doing any expensive operations
  if (!hasURLs(userPrompt)) {
    if (options?.verbose) {
      logger.log('No URLs detected in prompt, skipping URL processing');
    }
    return { userMessages: [], remainingPrompt: userPrompt };
  }

  // Per-request cache for URL content to avoid redundant fetching within the same request.
  // SECURITY: intentionally function-scoped (not module-level) to prevent cross-session or
  // cross-user data leakage in AWS Lambda warm starts.
  const urlContentCache = new Map<string, string>();

  sendStatusUpdate('Processing URLs from user prompt...');

  const userMessages: IMessage[] = [];
  const promptMeta = extractSnippetMeta(userPrompt);
  const urls = promptMeta.sections // don't include URLs inside code snippets
    .filter(s => s.type !== 'snippet')
    .map(s => detectURLs(s.content))
    .flat();
  const { imageUrls, nonImageUrls } = separateUrls(urls);

  if (options?.verbose) {
    logger.log(
      `Found ${urls.length} URLs: ${urls} and ${imageUrls.length} image URLs and ${nonImageUrls.length} non-image URLs.`
    );
  }

  const processedUrls: string[] = [];

  // Process image URLs
  if (imageUrls.length > 0) {
    const imageContent: MessageContentObject[] = imageUrls.map(url => ({
      type: 'image_url',
      image_url: {
        url: url,
      },
    }));
    const message: IMessage = {
      role: 'user',
      content: imageContent,
    };
    userMessages.push(message);
    processedUrls.push(...imageUrls);
  }
  // Process non-image URLs with per-request caching (dedupes same URL within single prompt)
  const nonImageUrlPromises = nonImageUrls.map(async url => {
    try {
      // Check per-request cache first (dedupes if same URL appears multiple times in prompt)
      const cached = urlContentCache.get(url);
      let textContent: string;

      if (cached) {
        // SECURITY LOG: Track cache hits for audit trail
        logger.info('URL_FETCH', {
          userId,
          url: sanitizeUrlForLogging(url),
          cacheHit: true,
          source: 'same-request-dedup',
        });
        textContent = cached;
      } else {
        const result = await fetchAndParseURL(url, { logger });
        if (typeof result.textContent !== 'string') throw new Error('textContent is not a string');
        textContent = result.textContent;

        // SECURITY LOG: Track URL fetches for audit trail
        logger.info('URL_FETCH', {
          userId,
          url: sanitizeUrlForLogging(url),
          cacheHit: false,
          contentLength: textContent.length,
        });

        // Cache the result for this request only
        urlContentCache.set(url, textContent);
      }

      const urlContentTruncated = textContent.length > maxContentBuffer!;
      if (urlContentTruncated) {
        logger.warn(
          `[processUrlsFromPrompt] Truncated fetched content for ${sanitizeUrlForLogging(url)} from ` +
            `${textContent.length} to ${maxContentBuffer} chars to fit the context window.`
        );
      }
      const message: IMessage = {
        role: 'user',
        content:
          `For context: ${textContent.substring(0, maxContentBuffer!)}` +
          (urlContentTruncated ? URL_TRUNCATION_NOTICE : ''),
      };
      urlDerivedMessages.add(message);
      processedUrls.push(url);
      return message;
    } catch (error) {
      // We don't want to throw an error here, just log it and continue
      logger.warn(`Failed to process non-image URL: ${url}`, error);
      return null;
    }
  });

  const nonImageResults = await Promise.all(nonImageUrlPromises);
  nonImageResults.forEach(result => {
    if (result) {
      userMessages.push(result);
    }
  });

  // Remove processed URLs from the user prompt. Escape each URL before building the
  // alternation: URL_REGEX can emit `?` and `.`, so a URL like `https://example.com/a?b=1`
  // used to compile to a pattern that no longer matched its own text and was left in the
  // prompt (or mis-stripped). Its character classes cannot emit `(`/`+`/`*`, so backtracking
  // was never the exposure here - correct stripping is.
  const remainingPrompt = processedUrls.length
    ? userPrompt.replace(new RegExp(processedUrls.map(escapeRegex).join('|'), 'gi'), '').trim()
    : userPrompt.trim();

  return { userMessages, remainingPrompt };
}

/**
 * Computes cosine similarity between two vectors
 * Returns a value between -1 and 1, where 1 means identical, 0 means orthogonal, -1 means opposite
 */
export function computeCosineSimilarity(vector1: number[], vector2: number[]): number {
  // Vectors of different dimensions cannot be compared: this happens when the
  // Default Embedding Model changes and old chunks were embedded at another
  // dimension (e.g. switching between Ollama nomic-embed-text at 768 and OpenAI
  // at 1536). Score 0 keeps the mismatch out of results instead of returning NaN.
  if (vector1.length !== vector2.length) return 0;
  const dotProduct = vector1.reduce((sum, value, index) => sum + value * vector2[index], 0);
  const magnitude1 = Math.sqrt(vector1.reduce((sum, value) => sum + value * value, 0));
  const magnitude2 = Math.sqrt(vector2.reduce((sum, value) => sum + value * value, 0));
  return dotProduct / (magnitude1 * magnitude2);
}

/**
 * Total order for the top-K: `chunkId` breaks score ties so the result cannot depend on page arrival.
 *
 * Byte comparison, NOT localeCompare: the cursor check and Mongo's `_id` ascending sort both order these
 * ids bytewise, and running a collation-aware comparator over the same key is how the determinism this
 * tiebreaker exists to provide would quietly erode. They agree for lowercase hex today; one comparison
 * means there is nothing to keep in agreement.
 */
const compareRankedChunks = (a: { score: number; chunkId: string }, b: { score: number; chunkId: string }) =>
  b.score - a.score || (a.chunkId < b.chunkId ? -1 : a.chunkId > b.chunkId ? 1 : 0);

/**
 * Similarity-select up to COSINE_SEARCH_TOP_K chunks of one attached file.
 *
 * Reads through the projected keyset reader in bounded pages, so peak memory is one page plus the
 * top-K rather than the whole file - this runs once per attached file at FILE_PROCESSING_CONCURRENCY,
 * on every completion that has attachments.
 *
 * `totalChunks` is the file's true chunk count, NOT what this scan read. The caller uses it to decide
 * whether to tell the model it is holding a subset, and both the scan bound and the reader's
 * DB-layer vectorless filter make "chunks read" smaller than "chunks in the file".
 */
async function cosineSearch(
  file: IFabFileDocument,
  userPromptVector: number[],
  {
    db,
    logger,
  }: {
    db: {
      fabfilechunks: Pick<IFabFileChunkRepository, 'findVectorsByFabFileIds' | 'countByFabFileId'>;
    };
    logger: Logger;
  }
): Promise<{
  results: Array<{ chunkId: string; content: string; score: number }>;
  unranked: Array<{ chunkId: string; content: string; score: number }>;
  totalChunks: number;
  scanned: number;
  scanTruncated: boolean;
  skipped: { dimensionMismatch: number; nonFinite: number };
}> {
  const queryDim = userPromptVector.length;
  const totalChunks = await db.fabfilechunks.countByFabFileId(file.id);

  const ranked: Array<{ chunkId: string; content: string; score: number; position: number }> = [];
  // The head of the file's VECTOR-BEARING chunks - not of the file. These come from
  // findVectorsByFabFileIds, which filters `vector: { $exists: true, $ne: [] }`, so on a
  // partially-vectorized file this starts at the first vectorized chunk rather than the first chunk.
  // That is survivable precisely because `totalChunks` counts the vectorless ones too, so the caller
  // still declares an excerpt rather than claiming the whole file.
  //
  // Kept regardless of whether a chunk could be SCORED. When scoring rejects everything - a file whose
  // chunks all sit in another embedding space - this is real content the caller can still hand over, at
  // the same order of memory as the top-K. The alternative is leaning on the raw-content read, which
  // cannot decode every format that CAN be chunked (a vectorized file of a mime type getFileContent
  // rejects as unsupported still has chunks), so the attachment would reach the model as nothing at all.
  const head: Array<{ chunkId: string; content: string; score: number }> = [];
  let scanned = 0;
  let scanTruncated = false;
  let dimensionMismatch = 0;
  let nonFinite = 0;
  let cursor: string | undefined;

  // Every page consumes at least one row, so this bounds the loop even if a page somehow failed to
  // advance the cursor. Paired with the strict-increase check below, which throws rather than spins.
  const maxPages = Math.ceil(COSINE_SEARCH_MAX_CHUNKS_SCANNED / COSINE_SEARCH_CHUNK_PAGE_SIZE) + 1;

  for (let page = 0; page < maxPages; page++) {
    const remaining = COSINE_SEARCH_MAX_CHUNKS_SCANNED - scanned;
    if (remaining <= 0) {
      scanTruncated = true;
      break;
    }
    // Consume at most `want`, but ask for one extra row to learn whether more exist. Without the
    // probe, a file that exactly fills the bound is indistinguishable from one that overflows it and
    // we would report a truncation that never happened.
    const want = Math.min(COSINE_SEARCH_CHUNK_PAGE_SIZE, remaining);
    const rows = await db.fabfilechunks.findVectorsByFabFileIds([file.id], {
      limit: want + 1,
      afterChunkId: cursor,
    });
    if (rows.length === 0) break;

    const moreExist = rows.length > want;
    // The probe row is past the bound: scoring it would let the page boundary decide the top-K.
    const usable = moreExist ? rows.slice(0, want) : rows;

    // Checked before the page is scored, not after: a stuck cursor would otherwise score and count
    // the same rows again on its way to throwing.
    const nextCursor = usable[usable.length - 1].id;
    if (cursor !== undefined && !(nextCursor > cursor)) {
      throw new Error(
        `[cosineSearch] chunk cursor failed to advance past ${cursor} for file ${file.id}; refusing to re-read the same page`
      );
    }
    cursor = nextCursor;

    for (const chunk of usable) {
      // Read order is ascending `_id`, i.e. the order the chunks were written.
      const position = scanned;
      scanned++;
      if (head.length < COSINE_SEARCH_TOP_K) {
        head.push({ chunkId: chunk.id, content: chunk.text, score: 0 });
      }
      // Chunks embedded under a different model score against a different space. computeCosineSimilarity
      // returns 0 on a width mismatch, and a 0 is not a rejection: on a sparse file it still occupies a
      // top-K slot and displaces nothing useful with nothing useful.
      if (chunk.vector.length !== queryDim) {
        dimensionMismatch++;
        continue;
      }
      const score = computeCosineSimilarity(userPromptVector, chunk.vector);
      // A zero-magnitude vector makes cosine NaN, and NaN fails every comparison - it would sort ahead
      // of every real hit instead of being rejected.
      if (!Number.isFinite(score)) {
        nonFinite++;
        continue;
      }
      ranked.push({ chunkId: chunk.id, content: chunk.text, score, position });
    }

    // Trim every page so chunk TEXT is never held for more than one page plus the top-K.
    if (ranked.length > COSINE_SEARCH_TOP_K) {
      ranked.sort(compareRankedChunks);
      ranked.length = COSINE_SEARCH_TOP_K;
    }

    if (!moreExist) break;
  }

  if (scanTruncated) {
    logger.warn(
      `[cosineSearch] Scanned ${scanned}/${totalChunks} chunk(s) of "${file.fileName}" before hitting the ` +
        `${COSINE_SEARCH_MAX_CHUNKS_SCANNED}-chunk bound; selection is over the scanned prefix only.`
    );
  }

  // `ranked` is already the top-K (the per-page trim above keeps it there), so all that is left is
  // presentation. Similarity decides WHICH chunks; document order decides how they are PRESENTED -
  // returning them in score order handed the model a scrambled file even when every chunk was
  // delivered, which is one of the ways it ends up naming a mid-file row as the last.
  return {
    results: ranked.sort((a, b) => a.position - b.position).map(({ position, ...rest }) => rest),
    unranked: head,
    totalChunks,
    scanned,
    scanTruncated,
    skipped: { dimensionMismatch, nonFinite },
  };
}

/**
 * Why an attached file did not reach the model whole. Coarse on purpose: the band is what the
 * per-turn delivery summary tallies and what an operator greps for, while `message` carries the
 * user-facing sentence. `truncated` is the one band that is still a delivery.
 */
export type FabFileNoticeBand =
  | 'unresolved'
  | 'audio'
  | 'video'
  | 'image_not_serveable'
  | 'image_too_large'
  | 'vision_unsupported'
  | 'unsupported_backend'
  | 'unsupported_type'
  | 'read_failed'
  | 'no_readable_content'
  | 'truncated';

/**
 * One per-file statement about delivery, produced at every site that can drop or shorten an
 * attachment. Replaces the `errorMessages` these sites used to (mostly not) emit: the caller had
 * commented the destructure out, so a dropped attachment reached neither the prompt nor the user and
 * the model answered as though the file were present (#2228). `delivered: true` means content DID
 * reach the prompt and the notice describes what is missing from it.
 */
export interface FabFileNotice {
  fabFileId: string;
  fileName: string;
  band: FabFileNoticeBand;
  message: string;
  delivered: boolean;
}

/**
 * Downscales an image to fit the model's dimension limit. Injected into
 * processFabFilesServer (see its deps) rather than imported here so this module -
 * and thus the @bike4mind/utils barrel - carries no jimp dependency. Server callers
 * pass `ensureImageWithinDimensionLimit` from '@bike4mind/utils/imageResize'. See #660.
 * `null` means the image declares a canvas too large to decode safely, so it cannot be made to
 * fit; every call site must skip the file with a notice rather than send it on.
 */
type ResizeImageForModel = (imageBuffer: Buffer, maxDimension?: number, logger?: Logger) => Promise<Buffer | null>;

/** Passthrough default: no resize when a caller doesn't inject one. */
const noopResize: ResizeImageForModel = async imageBuffer => imageBuffer;

/**
 * Skip an image whose declared canvas is over the decode budget (resizeImageForModel returned
 * null). It is never decoded, so it cannot be downscaled here - only a smaller upload fixes it.
 * Every vision path that drops a file has to push a notice, or the file reaches neither the prompt
 * nor the user (#2228).
 */
async function noticeOversizedCanvas(
  file: IFabFileDocument,
  fileNotices: FabFileNotice[],
  logger: Logger,
  sendStatusUpdate: (status: string) => Promise<void>
): Promise<void> {
  const message = `\u26a0\ufe0f Image "${file.fileName}" declares too large a canvas to process and was not sent. Please delete this file and re-upload a smaller image.`;
  logger.warn(message);
  await sendStatusUpdate(message);
  fileNotices.push({
    fabFileId: file.id,
    fileName: file.fileName,
    band: 'image_too_large',
    message,
    delivered: false,
  });
}

export async function processFabFilesServer(
  embeddingFactory: EmbeddingRuntime,
  fabFiles: IFabFileDocument[],
  userPrompt: string,
  /**
   * Total tokens of attached-file content this turn may contribute, derived from the
   * model's INPUT window. Was previously the output-token cap, which bore no relation
   * to how much of a file could be read. Split across the text files below.
   */
  attachedContentTokenBudget: number,
  modelInfo: ModelInfo,
  sendStatusUpdate: (status: string) => Promise<void>,
  {
    logger,
    storage,
    db,
    // Injected (see ResizeImageForModel) so this module carries no jimp dependency.
    // Defaults to a passthrough when omitted. #660
    resizeImageForModel = noopResize,
    takeProjectInstructionText,
  }: {
    logger: Logger;
    storage: BaseStorage;
    db: {
      fabfilechunks: Pick<IFabFileChunkRepository, 'findVectorsByFabFileIds' | 'countByFabFileId'>;
      fabfiles: Pick<IFabFileRepository, 'update'>;
      caches: ICacheRepository;
    };
    resizeImageForModel?: ResizeImageForModel;
    /** Collects selected project prompt text before attachment framing. Other project files stay data. */
    takeProjectInstructionText?: (file: IFabFileDocument, content: string) => boolean;
  },
  progressCallback?: (progress: number, total: number) => Promise<void>
): Promise<{
  userMessages: IMessage[];
  fileNotices: FabFileNotice[];
  deliveredFileIds: string[];
  fullyDeliveredFileIds: string[];
}> {
  if (!fabFiles || fabFiles.length === 0) {
    return { userMessages: [], fileNotices: [], deliveredFileIds: [], fullyDeliveredFileIds: [] };
  }

  const fileProcessingStartTime = Date.now();
  let systemContent = '';
  const userMessages: IMessage[] = [];
  // One entry per file that was dropped or shortened. Every early `return` inside
  // processFileInParallel below must push one, and the sweep after the Promise.all catches any that
  // did not - the caller turns these into a statement to the model and to the user, so a silent
  // drop here is the whole defect this exists to prevent (#2228).
  const fileNotices: FabFileNotice[] = [];
  // Ids that actually contributed content below - NOT every id in `fabFiles`. A file can be
  // silently skipped (audio, an unserveable/oversized/unsupported-backend image, an unsupported
  // file type, a corrupted/404 read) with no content ever reaching a message. Callers that need
  // to tell a caller-facing consumer "this file's content is already in the prompt" must use this
  // set, not the input list (see #1163 - a caller claiming inclusion for a silently-skipped file
  // asserts something false).
  const deliveredFileIds = new Set<string>();
  // Subset of deliveredFileIds whose ENTIRE content reached the prompt - excludes a cosine
  // excerpt, a scan that never reached every chunk, or a raw-content read truncated to fit the
  // token budget. A caller claiming "you have everything, no need to search further" for a file
  // that is only in `deliveredFileIds` (delivered, but not fully) asserts something false (#1163
  // review: partial delivery was being described with wording that implied completeness).
  const fullyDeliveredFileIds = new Set<string>();

  // Collect non-system file contents to combine into a single context message
  const contextFiles: { fileName: string; content: string }[] = [];

  const supportsVision = modelInfo?.supportsVision ?? false;

  if (fabFiles.length > 0) {
    sendStatusUpdate('Munching attached files...');
  }

  const imageContent: MessageContentObject[] = [];

  // Process files in parallel, batched by concurrency limit.
  const concurrencyLimit = process.env.FILE_PROCESSING_CONCURRENCY
    ? parseInt(process.env.FILE_PROCESSING_CONCURRENCY)
    : 6;
  const chunks = [];
  for (let i = 0; i < fabFiles.length; i += concurrencyLimit) {
    chunks.push(fabFiles.slice(i, i + concurrencyLimit));
  }

  let processedFiles = 0;
  const totalFiles = fabFiles.length;

  // Memoize the user prompt vectorization for each embedding model
  const embeddingStartTime = Date.now();
  const userVectorPrompt: { [embeddingModel: string]: number[] } = {};
  const selectedEmbeddingModel = embeddingFactory.defaultModel;

  // Embedding the query powers semantic chunk selection over vectorized files, but it is an
  // OPTIMIZATION, not a prerequisite for answering. A failure here - provider down, key revoked or
  // scoped out of the embeddings endpoint, rate limited - must not abort the whole turn: without
  // this guard a single 401 surfaced as "OpenAI rejected the embedding request" and no file reached
  // the model at all. On failure we leave userVectorPrompt empty and every file falls through to the
  // raw-content path below, so the attachment still reaches the model.
  try {
    userVectorPrompt[selectedEmbeddingModel] = await generateSafeEmbedding(
      bindEmbeddingModel(embeddingFactory, selectedEmbeddingModel),
      userPrompt,
      logger
    );
  } catch (error) {
    // Pass a string, not the Error object: the structured logger serializes a raw Error to `{}`,
    // which drops exactly the reason (401 vs rate limit vs network) an operator needs in this
    // degraded-mode line. Keep the class name too - for an EmbeddingAuthError it is the cheapest
    // signal that this is a credential problem rather than a timeout.
    logger.warn(
      `[processFabFilesServer] Query embedding failed (${selectedEmbeddingModel}); ` +
        'falling back to raw file content for this turn.',
      error instanceof Error ? `${error.name}: ${error.message}` : String(error)
    );
  }

  const embeddingTime = Date.now() - embeddingStartTime;
  logger.info(`🕐 [processFabFilesServer] User prompt embedding completed in ${embeddingTime}ms`);

  // Cache for file content to avoid redundant processing
  // The char caps below are applied per file and never summed, so the budget has to be
  // divided up front or N files would each get the full allowance. Images are excluded:
  // they do not consume this text budget.
  const textFileCount = Math.max(1, fabFiles.filter(f => !isImageAttachment(f.mimeType)).length);
  // Guard the per-file share against 0: the char caps below read a non-positive budget
  // as "no budget supplied" and fall back to a flat MAX_FILE_SIZE per file, which at N
  // files is unbounded. A caller that genuinely has no room should send no files.
  const maxTokens = Math.max(1, Math.floor(attachedContentTokenBudget / textFileCount));

  const countTokens = attachmentTokenCounter(modelInfo.id, logger);

  const fileContentCache = new Map<string, string>();

  const processFileInParallel = async (file: IFabFileDocument): Promise<void> => {
    // Set true only at an actual content-adding site below; read once at the end of the try
    // block. Local per-invocation state, so concurrent files in the same batch never interfere.
    let delivered = false;
    // Set alongside `delivered` only when the WHOLE file (not an excerpt/truncated head) reached
    // the prompt. Defaults to true at each image site (always delivered whole) and is narrowed to
    // false explicitly on the two text paths that can partially deliver.
    let fullyDelivered = false;
    try {
      // Generated audio and video are never LLM input: no model accepts them as attachments, and the
      // non-image branch below would otherwise try to read the bytes as text. This is the authoritative
      // attachment guard - every chat/agent path funnels through here, so a file that slips past the
      // attach UI still can't reach the model.
      if (isMediaOnlyMimeType(file.mimeType)) {
        const mediaKind = isAudioMimeType(file.mimeType) ? 'audio' : 'video';
        logger.warn(
          `[processFabFilesServer] Skipping ${mediaKind} file ${file.fileName} - ${mediaKind} is not attachable to an LLM.`
        );
        fileNotices.push({
          fabFileId: file.id,
          fileName: file.fileName,
          band: mediaKind,
          message: `"${noticeFileName(file.fileName)}" is ${mediaKind === 'audio' ? 'an audio' : 'a video'} file and was not sent: no model accepts ${mediaKind} as input.`,
          delivered: false,
        });
        return;
      }

      if (supportsVision && isImageAttachment(file.mimeType)) {
        // Never send a not-yet-clean or blocked uploaded image to the model.
        if (!isImageServeable(file)) {
          logger.warn(
            `[processFabFilesServer] Skipping image file ${file.fileName} — held pending moderation or blocked (#9776 Q2b).`
          );
          fileNotices.push({
            fabFileId: file.id,
            fileName: file.fileName,
            band: 'image_not_serveable',
            message: `Image "${noticeFileName(file.fileName)}" was not sent: it is held pending moderation or has been blocked.`,
            delivered: false,
          });
          return;
        }

        sendStatusUpdate(`Processing image file ${file.fileName}...`);

        const sendImageLink = modelInfo?.backend !== ModelBackend.SubQ;
        if (!file.filePath) throw new Error(`No storage path for image file ${file.fileName}`);
        const fileUrl = sendImageLink ? await getCachedSignedUrl(file.filePath, storage, db) : undefined;
        if (sendImageLink && !fileUrl) {
          throw new Error(`Failed to get signed URL for file ${file.fileName}`);
        }

        switch (modelInfo?.backend) {
          case ModelBackend.OpenAI:
          case ModelBackend.XAI:
          // Moonshot takes OpenAI's base64 `image_url` block verbatim. Grouped
          // here rather than given its own case because the payload is identical;
          // without it every Kimi model advertising supportsVision would accept
          // an attachment, drop it at `default`, and answer as if blind.
          case ModelBackend.Kimi:
          // Same OpenAI base64 block. Only deepseek-flash is multimodal; the
          // supportsVision gate above keeps deepseek-v4-pro from ever reaching
          // this switch, so grouping on the backend is safe.
          case ModelBackend.DeepSeek:
          // SubQ takes the same base64 `image_url` block and rejects an http(s) URL with a 400, so the
          // bytes are always inlined here.
          case ModelBackend.SubQ: {
            // Download image from S3 and send as base64 data URL.
            // Presigned S3 URLs cause timeouts when OpenAI/XAI servers try to fetch them.
            const openaiImageBuffer = await storage.download(file.filePath);
            const { mime: openaiMimeType } = await getFileType(openaiImageBuffer, file.fileName, file.mimeType);
            const openaiBase64 = openaiImageBuffer.toString('base64');

            imageContent.push({
              type: 'image_url',
              image_url: {
                url: `data:${openaiMimeType};base64,${openaiBase64}`,
              },
            });
            // Add filename and fabFileId as text context to prevent hallucinated filenames
            imageContent.push({
              type: 'text',
              text: `${fileUrl ? `Image URL: ${fileUrl}\n` : ''}File: "${file.fileName}" (fabFileId: ${file.id})\nWhen referencing this file, use the exact filename "${file.fileName}" \u2014 do not rename based on image content.`,
            });
            delivered = true;
            fullyDelivered = true; // images are always delivered whole
            break;
          }

          case ModelBackend.Anthropic:
          case ModelBackend.Gemini:
          case ModelBackend.Bedrock:
            if (
              modelInfo.backend === ModelBackend.Anthropic ||
              modelInfo.id.includes('anthropic') ||
              modelInfo.id.includes('gemini') ||
              modelInfo.adapterFamily === 'bedrock-converse' ||
              isConverseBedrockModel(String(modelInfo.id))
            ) {
              // Check image size before downloading (Anthropic has 5MB base64 limit)
              // We use 3.5MB as safe threshold since base64 encoding adds ~33% overhead
              const MAX_IMAGE_SIZE_MB = 3.5;
              const fileSizeMB = file.fileSize / (1024 * 1024);

              if (fileSizeMB > MAX_IMAGE_SIZE_MB) {
                const backendName = modelInfo.backend.toUpperCase();
                const errorMsg = `⚠️ Image "${file.fileName}" (${fileSizeMB.toFixed(1)}MB) is too large for ${backendName}. Max: ${MAX_IMAGE_SIZE_MB}MB. Please delete this file and re-upload to auto-resize.`;

                logger.warn(errorMsg);
                await sendStatusUpdate(errorMsg);

                // Skip this image but continue processing other files
                fileNotices.push({
                  fabFileId: file.id,
                  fileName: file.fileName,
                  band: 'image_too_large',
                  message: errorMsg,
                  delivered: false,
                });

                return;
              }

              // Download image, enforce dimension limit, and detect actual format
              const rawImageBuffer = await storage.download(file.filePath!);
              const imageBuffer = await resizeImageForModel(rawImageBuffer, undefined, logger);
              if (imageBuffer === null) {
                await noticeOversizedCanvas(file, fileNotices, logger, sendStatusUpdate);
                return;
              }
              const imageData = imageBuffer.toString('base64');

              // Detect actual mime type from buffer to avoid mismatches with Anthropic API
              const { mime: actualMimeType } = await getFileType(imageBuffer, file.fileName, file.mimeType);

              imageContent.push({
                type: 'image',
                source: {
                  type: 'base64',
                  media_type: actualMimeType,
                  data: imageData,
                },
              });
              // Add filename and fabFileId as text context to prevent hallucinated filenames
              imageContent.push({
                type: 'text',
                text: `Image URL: ${fileUrl}\nFile: "${file.fileName}" (fabFileId: ${file.id})\nWhen referencing this file, use the exact filename "${file.fileName}" — do not rename based on image content.`,
              });
              delivered = true;
              fullyDelivered = true; // images are always delivered whole
            } else if (modelInfo.id.startsWith('moonshot')) {
              // Bedrock-served Kimi speaks OpenAI on the Invoke path, so it takes
              // the base64 `image_url` block rather than the Anthropic `source`
              // block the branch above builds. Without this it would fall to the
              // warn below while still advertising supportsVision.
              const moonshotBuffer = await resizeImageForModel(
                await storage.download(file.filePath!),
                undefined,
                logger
              );
              if (moonshotBuffer === null) {
                await noticeOversizedCanvas(file, fileNotices, logger, sendStatusUpdate);
                return;
              }
              const { mime: moonshotMimeType } = await getFileType(moonshotBuffer, file.fileName, file.mimeType);
              const moonshotBase64 = moonshotBuffer.toString('base64');

              // Bedrock caps the Invoke body around 3 MB. If even the resized image
              // still exceeds it, skip with the same friendly re-upload guidance the
              // Anthropic branch gives rather than letting Bedrock reject the whole
              // request with a raw ValidationException. Checked post-resize so we only
              // reject images that are genuinely too large.
              const MOONSHOT_MAX_BASE64_BYTES = 3_000_000;
              if (moonshotBase64.length > MOONSHOT_MAX_BASE64_BYTES) {
                const encodedMB = (moonshotBase64.length / (1024 * 1024)).toFixed(1);
                const errorMsg = `⚠️ Image "${file.fileName}" (${encodedMB}MB encoded) is too large for ${modelInfo.name}. Max ~3MB. Please delete this file and re-upload a smaller image.`;
                logger.warn(errorMsg);
                await sendStatusUpdate(errorMsg);
                fileNotices.push({
                  fabFileId: file.id,
                  fileName: file.fileName,
                  band: 'image_too_large',
                  message: errorMsg,
                  delivered: false,
                });
                return;
              }

              imageContent.push({
                type: 'image_url',
                image_url: { url: `data:${moonshotMimeType};base64,${moonshotBase64}` },
              });
              imageContent.push({
                type: 'text',
                text: `Image URL: ${fileUrl}\nFile: "${file.fileName}" (fabFileId: ${file.id})\nWhen referencing this file, use the exact filename "${file.fileName}" — do not rename based on image content.`,
              });
              delivered = true;
              fullyDelivered = true; // images are always delivered whole
            } else {
              logger.warn(
                `Vision support for the model ${modelInfo.id} is not implemented. Skipping image processing.`
              );
              fileNotices.push({
                fabFileId: file.id,
                fileName: file.fileName,
                band: 'vision_unsupported',
                message: `Image "${noticeFileName(file.fileName)}" was not sent: image input is not implemented for ${modelInfo.name ?? modelInfo.id}.`,
                delivered: false,
              });
            }

            break;

          case ModelBackend.Ollama: {
            // Vision-capable local models take the image inline. We build the same
            // Anthropic-style base64 block the Anthropic path uses; the Ollama
            // backend later maps it into Ollama's images[] field. Enforce the
            // dimension cap so a large upload does not blow the local context.
            const rawImageBuffer = await storage.download(file.filePath!);
            const imageBuffer = await resizeImageForModel(rawImageBuffer, undefined, logger);
            if (imageBuffer === null) {
              await noticeOversizedCanvas(file, fileNotices, logger, sendStatusUpdate);
              return;
            }
            const { mime: ollamaMimeType } = await getFileType(imageBuffer, file.fileName, file.mimeType);
            const ollamaBase64 = imageBuffer.toString('base64');

            // Soft byte guard paralleling the Anthropic/Gemini path above: even after
            // the dimension cap, a heavy image inflates the prompt and can overflow a
            // small local model's context window. Warn (do not drop) so the operator
            // can shrink the upload if the model then misbehaves.
            const OLLAMA_IMAGE_WARN_MB = 3.5;
            const ollamaImageSizeMB = imageBuffer.byteLength / (1024 * 1024);
            if (ollamaImageSizeMB > OLLAMA_IMAGE_WARN_MB) {
              const warnMsg = `Image "${file.fileName}" (${ollamaImageSizeMB.toFixed(1)}MB) is large for a local model and may exceed its context window.`;
              logger.warn(`[processFabFilesServer] ${warnMsg}`);
              await sendStatusUpdate(warnMsg);
            }

            imageContent.push({
              type: 'image',
              source: {
                type: 'base64',
                media_type: ollamaMimeType,
                data: ollamaBase64,
              },
            });
            // Add filename and fabFileId as text context to prevent hallucinated filenames.
            imageContent.push({
              type: 'text',
              text: `Image URL: ${fileUrl}\nFile: "${file.fileName}" (fabFileId: ${file.id})\nWhen referencing this file, use the exact filename "${file.fileName}". Do not rename based on image content.`,
            });
            delivered = true;
            fullyDelivered = true; // images are always delivered whole
            break;
          }

          default:
            logger.error(`Unsupported backend for model ${modelInfo.id} backend ${modelInfo?.backend ?? 'undefined'}`);
            fileNotices.push({
              fabFileId: file.id,
              fileName: file.fileName,
              band: 'unsupported_backend',
              message: `Image "${noticeFileName(file.fileName)}" was not sent: this model's backend does not accept image attachments.`,
              delivered: false,
            });
            break;
        }
      } else if (!supportsVision && isImageAttachment(file.mimeType)) {
        logger.warn(`File ${file.fileName} is an image but model does not support vision. Skipping...`);
        fileNotices.push({
          fabFileId: file.id,
          fileName: file.fileName,
          band: 'vision_unsupported',
          message: `Image "${noticeFileName(file.fileName)}" was not sent: ${modelInfo?.name ?? modelInfo?.id ?? 'this model'} cannot read images.`,
          delivered: false,
        });
      } else {
        // ada-002 is the HISTORICAL space unlabeled rows were written in, NOT the current default -
        // the default is 3-small now, and re-deriving this value from the default would read a legacy
        // corpus in a space it was never written in. Both models are 1536 wide, so the width guard
        // below cannot catch that; this constant is the only thing standing in its way.
        const embeddingModel =
          (file.embeddingModel as SupportedEmbeddingModel) ?? OpenAIEmbeddingModel.TEXT_EMBEDDING_ADA_002;
        const userVector = userVectorPrompt[embeddingModel];

        // Cosine chunk selection needs BOTH a vectorized file and a query vector in the same space.
        // A vectorized file with no usable query vector (the query embedding failed above, or the
        // file was stored under a different embedding model than this turn's default) must NOT be
        // dropped - fall through to the raw-content path so the attachment still reaches the model.
        //
        // A pending rebuild means the stored passages may predate the file's current text, so they are
        // never used here, whatever the chunk fields say.
        const rebuildPending = isChunkRebuildPending(file.chunkRebuildRequestedAt);
        const canCosineSearch = hasChunkContent(file) && !rebuildPending && !!userVector && userVector.length > 0;

        // Whether the cosine path actually put content in front of the model. It can select nothing
        // even on a vectorized file - every chunk embedded under another model, say - and an attachment
        // that silently contributes NOTHING is worse than one delivered as raw text, so anything
        // leaving this false falls through to the raw-content read below.
        let deliveredViaCosine = false;

        if (canCosineSearch) {
          // Perform cosine search for vectorized content
          sendStatusUpdate('Now doing retrieval augmented search');

          // clear error message if the file has been vectorized
          if (file.error?.startsWith('Knowledge in the workbench with the fileName')) {
            await db.fabfiles.update({ id: file.id, error: null });
          }

          const {
            results: rankedResults,
            unranked,
            totalChunks,
            scanned,
            scanTruncated,
            skipped,
          } = await cosineSearch(file, userVector, { db, logger });

          // Scoring can reject every chunk (all of them embedded in another space) while the file
          // still has perfectly good text. Handing over its head beats handing over nothing, and
          // beats depending on the raw-content reader, which throws on formats that ARE chunkable.
          const usedUnranked = rankedResults.length === 0 && unranked.length > 0;
          const searchResults = usedUnranked ? unranked : rankedResults;
          if (usedUnranked) {
            logger.warn(
              `[processFabFilesServer] No chunk of "${file.fileName}" could be scored ` +
                `(scanned=${scanned}, skippedDimensionMismatch=${skipped.dimensionMismatch}, ` +
                `skippedNonFinite=${skipped.nonFinite}, embeddingModel=${embeddingModel}); ` +
                `delivering the first ${unranked.length} chunk(s) in file order instead of ranking.`
            );
          }

          // Truncate search results to fit within the token budget
          const maxChars = maxTokens > 0 ? maxTokens * CHARS_PER_TOKEN : MAX_FILE_SIZE;
          const truncatedResults: Array<{ chunkId: string; content: string; score: number }> = [];
          let totalChars = 0;
          let totalTokens = 0;
          let anyChunkCut = false;

          for (const result of searchResults) {
            const chunkContent = result.content ?? '';
            const { head, tokens } = await headWithinBudget(
              chunkContent,
              { maxChars: maxChars - totalChars, maxTokens: maxTokens - totalTokens },
              countTokens
            );
            if (head.length < chunkContent.length) {
              if (truncatedResults.length > 0) break;
              truncatedResults.push({ ...result, content: head });
              anyChunkCut = true;
              logger.warn(
                `[processFabFilesServer] Truncated vectorized chunk for "${file.fileName}" to fit token budget (${maxTokens}) from ${chunkContent.length} to ${head.length} characters`
              );
              break;
            }
            truncatedResults.push(result);
            totalTokens += tokens;
            totalChars += chunkContent.length;
          }

          if (truncatedResults.length > 0) {
            deliveredViaCosine = true;
            delivered = true;
            // Results arrive in file order, so every chunk with none cut is the whole file and needs
            // no notice. Every chunk WITH a cut is still contiguous, and the excerpt wording ("parts
            // between them were not sent") would misdescribe it - that is a head slice reached by
            // another route, so it takes the truncation wording. The loop only ever cuts a chunk when
            // the first one alone exceeds the budget (any later overflow breaks instead), so today
            // that means a single-chunk file; the condition is written on the invariant rather than
            // on the chunk count so it stays correct if the loop learns to cut a tail.
            //
            // `totalChunks` is the file's chunk count, so this stays a claim about the FILE and not
            // about the scan. `scanTruncated` is a separate arm because a bounded scan can hand over
            // every chunk it read while chunks it never reached still exist.
            // `usedUnranked` cannot claim the whole file on its own: the head is capped at the same
            // top-K, so it is only the whole file when the count agrees, which the comparison covers.
            const deliveredEveryChunk = !scanTruncated && totalChunks === truncatedResults.length;
            // Every chunk AND none cut is the only case with no notice below - that is the actual
            // "nothing missing" claim fullyDeliveredFileIds needs to make.
            fullyDelivered = deliveredEveryChunk && !anyChunkCut;
            let notice = '';
            if (!deliveredEveryChunk) notice = excerptNotice(file.fileName);
            else if (anyChunkCut) notice = CONTENT_TRUNCATION_NOTICE;

            const instructionText = takeProjectInstructionText
              ? truncatedResults.map(result => result.content).join('\n') + notice
              : '';
            if (!takeProjectInstructionText?.(file, instructionText)) {
              const body = `Data for ${noticeFileName(file.fileName)}:\n${FILENAME_DIGIT_NOTICE}\n${truncatedResults.map(r => `For context: ${r.content}`).join('\n')}`;
              userMessages.push({ role: 'user', content: body + notice + ATTACHMENT_END_DELIMITER });
            }

            if (notice) {
              logger.warn(
                `[processFabFilesServer] Delivered ${truncatedResults.length}/${totalChunks} chunk(s) of "${file.fileName}"` +
                  (deliveredEveryChunk
                    ? ', with the last cut to fit the character budget.'
                    : ' as similarity-ranked excerpts; the model is told not to read them as the whole file.')
              );
            }
          } else {
            // Nothing to hand over at all, so the file is vectorized on paper but carries no chunk
            // this reader can see. Raw content is the only remaining route.
            logger.warn(
              `[processFabFilesServer] "${file.fileName}" is marked vectorized but yielded no readable chunk ` +
                `(chunks=${totalChunks}, scanned=${scanned}, embeddingModel=${embeddingModel}). ` +
                `Falling back to raw content so the attachment still reaches the model.`
            );
          }
        }

        if (!deliveredViaCosine) {
          try {
            logger.info(
              `[processFabFilesServer] Using raw content path for "${file.fileName}" ` +
                `(vectorized=${hasChunkContent(file)}, haveQueryVector=${!!userVector}, maxTokens=${maxTokens})`
            );
            let errorMsg = null;

            let fabContent = fileContentCache.get(file.id);
            if (!fabContent) {
              fabContent = await getFileContent(file, {
                storage,
                logger,
              });
              fileContentCache.set(file.id, fabContent);
            }

            const maxSizeBasedonMaxTokens = maxTokens * CHARS_PER_TOKEN;
            const finalMaxFileSize = maxTokens > 0 ? maxSizeBasedonMaxTokens : MAX_FILE_SIZE;

            logger.log(`[processFabFilesServer] Final max file size: ${finalMaxFileSize}`);

            // Only HTML is scanned: other text types keep their data URIs, bounded by the token cap alone.
            let omittedCount = 0;
            if (file.mimeType === SupportedFabFileMimeTypes.HTML) {
              ({ content: fabContent, omittedCount } = omitEmbeddedData(fabContent));
            }
            const omissionMessage =
              omittedCount > 0
                ? `${omittedCount} embedded image(s) or other data in "${noticeFileName(file.fileName)}" were left out; attach them separately if they matter.`
                : '';
            const { head } = await headWithinBudget(fabContent, { maxChars: finalMaxFileSize, maxTokens }, countTokens);
            const isTruncated = head.length < fabContent.length;

            sendStatusUpdate('Adding file content to prompt...');
            fullyDelivered = !isTruncated && omittedCount === 0;
            if (isTruncated) {
              await sendStatusUpdate('File is too large, truncating...');
              const originalFileSize = fabContent.length;
              // In band, at the site that knows: assembly cannot tell a head-sliced file from a whole one,
              // so without this the model presents the slice as the complete file and names a mid-file
              // row as the last.
              fabContent = head + CONTENT_TRUNCATION_NOTICE;
              // "Vectorize your large file" is false advice for a file that IS vectorized and only
              // reached this path because nothing in it was searchable this turn. The shared prefix is
              // deliberate: it is what the cosine branch above clears, so whichever message we set here
              // goes away by itself once cosine selection works again.
              errorMsg =
                `Knowledge in the workbench with the fileName ${file.fileName} is ${originalFileSize} long which exceeds the ${head.length} characters that fit. ` +
                (canCosineSearch
                  ? "None of its vectorized chunks could be searched with this turn's embedding model, so it was sent as raw text and truncated. Re-vectorize it under the current embedding model, or select a model with a higher context window."
                  : 'Vectorize your large file or select a model with higher context window.');
              // Deliberately NOT errorMsg: that string is the operator-facing value persisted to
              // fabfiles.error (other UI reads it) and reads as internal jargon. The notice is what
              // the user and the model see, so it says the same thing in plain language.
              fileNotices.push({
                fabFileId: file.id,
                fileName: file.fileName,
                band: 'truncated',
                message:
                  `"${noticeFileName(file.fileName)}" was too large to send whole; only the first ` +
                  `${head.length} characters of ${originalFileSize} reached this conversation.` +
                  (omissionMessage && ` ${omissionMessage}`),
                delivered: true,
              });
            } else {
              // clear error message if the file fits
              errorMsg = null;
              if (omissionMessage) {
                // Reuses the 'truncated' band: the file was delivered minus its embedded data.
                fileNotices.push({
                  fabFileId: file.id,
                  fileName: file.fileName,
                  band: 'truncated',
                  message: omissionMessage,
                  delivered: true,
                });
              }
            }

            delivered = true;
            if (!takeProjectInstructionText?.(file, fabContent)) {
              if (file.system && !takeProjectInstructionText) {
                systemContent += fabContent;
              } else {
                contextFiles.push({ fileName: file.fileName, content: fabContent });
              }
            }

            // Never overwrite or clear an ingestion error, nor write one onto a file still awaiting
            // vectors: repair and lake convergence both read this field.
            const ownsError =
              !file.error ||
              file.error.startsWith('Knowledge in the workbench with the fileName') ||
              file.error === UNREADABLE_FILE_ERROR ||
              file.error === PASSWORD_PROTECTED_PDF_MESSAGE;
            const awaitingVectors = (file.vectorizedChunkCount ?? 0) < (file.chunkCount ?? 0);
            // A pending rebuild owns the error field until it settles. Even clearing the field here
            // could overwrite a failure the worker recorded after this turn loaded the file.
            if (ownsError && !awaitingVectors && !rebuildPending) {
              await db.fabfiles.update({ id: file.id, error: errorMsg });
            }
          } catch (e) {
            // Don't throw an error for unsupported file types
            if (e instanceof BadRequestError && e.message.includes('Unsupported file type')) {
              logger.warn(`Unsupported file type: ${file.fileName}`);
              fileNotices.push({
                fabFileId: file.id,
                fileName: file.fileName,
                band: 'unsupported_type',
                message: `"${noticeFileName(file.fileName)}" was not sent: its file type (${file.mimeType}) cannot be read as text.`,
                delivered: false,
              });
            } else if (isAxiosError(e) && e.response?.status === 404) {
              await sendStatusUpdate(`Skipping file ${file.fileName}. File might be corrupted or deleted`);
              await db.fabfiles.update({
                id: file.id,
                error: UNREADABLE_FILE_ERROR,
              });
              fileNotices.push({
                fabFileId: file.id,
                fileName: file.fileName,
                band: 'read_failed',
                message: `"${noticeFileName(file.fileName)}" could not be read and was not sent: it appears to be corrupted or deleted. Try uploading it again.`,
                delivered: false,
              });
            } else if (isPasswordProtectedPdfError(e)) {
              // An expected user outcome: warn without the stack, and tell the user why.
              logger.warn(`[processFabFilesServer] Skipping password-protected file ${file.fileName}`, {
                fileId: file.id,
              });
              await sendStatusUpdate(`Skipping password-protected file ${file.fileName}`);
              await db.fabfiles.update({ id: file.id, error: PASSWORD_PROTECTED_PDF_MESSAGE });
              fileNotices.push({
                fabFileId: file.id,
                fileName: file.fileName,
                band: 'read_failed',
                message: `"${noticeFileName(file.fileName)}" could not be read and was not sent: ${PASSWORD_PROTECTED_PDF_MESSAGE}`,
                delivered: false,
              });
            } else if (e instanceof CorruptedFileError) {
              await sendStatusUpdate(`Skipping corrupted file ${file.fileName}. Please try re-uploading`);
              await db.fabfiles.update({
                id: file.id,
                error: e.message,
              });
              fileNotices.push({
                fabFileId: file.id,
                fileName: file.fileName,
                band: 'read_failed',
                message: `"${noticeFileName(file.fileName)}" could not be read and was not sent: ${e.message}`,
                delivered: false,
              });
            } else {
              throw e;
            }
          }
        }
      }
      if (delivered) deliveredFileIds.add(file.id);
      if (fullyDelivered) fullyDeliveredFileIds.add(file.id);
    } catch (error) {
      // Per-line metadata, not updateMetadata: that mutates the run's shared logger, so every later
      // line - for every other file, and the rest of the run - was stamped with this file's ids.
      logger.error(`🕐 [processFabFilesServer] Error processing file ${file.fileName}:`, error, {
        fileId: file.id,
        filePath: file.filePath,
      });
      // Content already reached the prompt (a later step such as the metadata update threw), so
      // reporting read_failed would contradict what the model received.
      if (delivered) {
        deliveredFileIds.add(file.id);
        if (fullyDelivered) fullyDeliveredFileIds.add(file.id);
        return;
      }
      // Contain the failure to this file. Rethrowing rejected the whole Promise.all, so one
      // unreadable attachment dropped every sibling that had read fine along with it.
      fileNotices.push({
        fabFileId: file.id,
        fileName: file.fileName,
        band: 'read_failed',
        message: `"${noticeFileName(file.fileName)}" could not be read and was not sent: an unexpected error occurred while extracting its content.`,
        delivered: false,
      });
    }
  };

  // Process all chunks in parallel with progress tracking
  await Promise.all(
    chunks.map(chunk =>
      Promise.all(
        chunk.map(async file => {
          await processFileInParallel(file);
          processedFiles++;
          if (progressCallback) {
            await progressCallback(processedFiles, totalFiles);
          }
        })
      )
    )
  );

  // Structural backstop for the acceptance criterion. Every drop site above pushes its own notice,
  // but "every site remembers to" is a promise a future branch can break silently - which is exactly
  // how an attachment came to vanish with no content and no error (#2228). Anything that neither
  // delivered nor explained itself gets a generic notice here, so the set of undelivered ids and the
  // set of reported ids cannot diverge.
  const noticedFileIds = new Set(fileNotices.map(notice => notice.fabFileId));
  for (const file of fabFiles) {
    if (deliveredFileIds.has(file.id) || noticedFileIds.has(file.id)) continue;
    logger.warn(
      `[processFabFilesServer] "${file.fileName}" (${file.id}) contributed no content and produced no notice; ` +
        'reporting it as undelivered.'
    );
    fileNotices.push({
      fabFileId: file.id,
      fileName: file.fileName,
      band: 'no_readable_content',
      message: `"${noticeFileName(file.fileName)}" was not sent: no readable content could be extracted from it.`,
      delivered: false,
    });
  }

  if (imageContent.length > 0) {
    userMessages.push({
      role: 'user',
      content: imageContent,
    });
  }

  // Combine all context files into a single message.
  if (contextFiles.length > 0) {
    let combinedContent = '';

    if (contextFiles.length === 1) {
      // Single file: simple format
      combinedContent = `Here is the content from the attached file "${noticeFileName(contextFiles[0].fileName)}" for context:\n${FILENAME_DIGIT_NOTICE}\n\n${contextFiles[0].content}`;
    } else {
      // Multiple files: structured format with clear separation
      combinedContent = `Here are the contents from ${contextFiles.length} attached files for context. ${FILENAME_DIGIT_NOTICE}\n\n`;
      contextFiles.forEach((file, index) => {
        combinedContent += `--- File ${index + 1}: ${noticeFileName(file.fileName)} ---\n${file.content}\n\n`;
      });
    }

    userMessages.push({
      role: 'user',
      content: combinedContent + ATTACHMENT_END_DELIMITER,
    });
  }

  if (systemContent) {
    userMessages.push({
      role: 'system',
      content: systemContent.trim(),
    });
  }
  const fileProcessingTime = Date.now() - fileProcessingStartTime;
  logger.info(`📁 File processing completed in ${fileProcessingTime}ms for ${fabFiles.length} files`);
  return {
    userMessages,
    fileNotices,
    deliveredFileIds: Array.from(deliveredFileIds),
    fullyDeliveredFileIds: Array.from(fullyDeliveredFileIds),
  };
}

/**
 * Prepends the formatting system message. `formatPrompt` is the admin-editable
 * `FormatPromptTemplate` value; blank falls back to FORMAT_PROMPT_TEMPLATE, the shared default this
 * used to duplicate inline. That older inline wording ("Adhere to specific formatting requests...")
 * read as general compliance and bled into whether the model answered at all - see the const's
 * comment in @bike4mind/common schemas/settings.
 */
export function includeHardcodedSystemMessage(messages: IMessage[], formatPrompt: string): IMessage[] {
  const hardcodedSystemMessage: IMessage = {
    role: 'system',
    content: formatPrompt || FORMAT_PROMPT_TEMPLATE,
  };

  return [hardcodedSystemMessage, ...messages];
}

/**
 * Nouns that name a picture the user wants made. Matched on word boundaries because the previous
 * substring scan fired on any prompt merely containing one: `visual` matched "visualize", `graphic`
 * matched "graphical". Compiled once - this runs on every turn. No `g` flag, which would carry
 * `lastIndex` between calls and make the match depend on the previous prompt.
 *
 * `visual`, `graphic`, `diagram` and `snapshot` are deliberately gone rather than boundary-matched:
 * each reads naturally about something other than a picture ("visualize this data", "a snapshot of the
 * metrics"), and a request for a diagram or a chart is served by mermaid and artifacts, not by image
 * generation. Plurals and `photograph` are spelled out because the substring scan matched those for
 * free and a bare word-boundary list would silently stop firing on them.
 *
 * Errs toward missing a request rather than inventing one. A missed prompt costs a hint the model can
 * still get from the tool's own schema; a wrongly matched one plants a MUST-generate-an-image order on
 * a turn the user never asked about images.
 */
const IMAGE_REQUEST_PATTERN =
  /\b(?:images?|illustrations?|photos?|photographs?|pictures?|watercolou?rs?|paintings?|comic\s+books?)\b/i;

/**
 * Prepends the image-generation nudge, but only when `image_generation` actually reached the model's
 * tool schema this turn. Pointing a model at a tool it does not have makes it emit the call as leaked
 * JSON text in the reply, which is why the blog-workflow prompt gates the same way - see
 * ChatCompletionProcess, where `imageGenerationAvailable` is resolved from the built tool list.
 *
 * That list is the truthful source for presence but says nothing about usability: a tool whose
 * provider key is missing is still listed, and still refuses at dispatch rather than degrading, so
 * this gate cannot cover that case (#1103).
 *
 * It also only decides the turn it runs on. A turn that starts with the tool and later gives it up -
 * every backend drops tools once the tool-call budget is spent - is handled by the `requiresTool`
 * marker set below, which `stripToolDependentMessages` acts on at those sites.
 */
export function includeImagePromptSystemMessage(
  messages: IMessage[],
  userPrompt: string,
  imageGenerationAvailable: boolean
): IMessage[] {
  if (!imageGenerationAvailable) {
    return messages;
  }

  if (!IMAGE_REQUEST_PATTERN.test(userPrompt)) {
    return messages;
  }

  const imageSystemMessage: IMessage = {
    role: 'system',
    content: `When the user requests an image, you MUST use the image_generation tool to create it. Craft a vivid and imaginative prompt parameter for the tool based on the user's request and available context.`,
    // Dropped again if the turn later continues without tools; see stripToolDependentMessages.
    requiresTool: 'image_generation',
  };

  return [imageSystemMessage, ...messages];
}

// Priority order for message retention (lower number = higher priority)
const MESSAGE_PRIORITY = {
  system: 0, // Keep all system prompts
  user: 1, // Prioritize user messages
  assistant: 2, // Assistant responses lower priority
  tool: 3, // Tool results as needed
} as const;

// Last resort: truncate message content to a token limit. Prefer dropping complete messages.
const truncateMessageContent = (message: IMessage, tokenLimit: number): IMessage => {
  let content: MessageContent = message.content || '';

  const estimatedTokens = estimateTokenLength(messageContentText(message));

  if (estimatedTokens > tokenLimit) {
    const ratio = (0.9 * tokenLimit) / estimatedTokens;

    if (Array.isArray(content)) {
      // Array content truncates by whole blocks, so keep at least one: flooring to zero yields an
      // empty content array, which providers reject. A single oversized block cannot be shrunk this
      // way at all - the caller's budget check is what catches that.
      const truncatedLength = Math.max(1, Math.floor(content.length * ratio));
      content = content.slice(0, truncatedLength);
    } else {
      const truncatedLength = Math.floor((content as string).length * ratio);
      content = (content as string).slice(0, truncatedLength);
    }
  }
  return { ...message, content };
};

// Process messages, keeping complete ones over truncation to avoid mid-content cuts that cause
// hallucinations. Never returns more than `tokenBudget` worth of messages, except in the truncation
// fallback at the bottom: that stays under 90% of the budget, plus the truncation notice and the
// attachment end boundary when a notice is passed - which on a very small budget can put the total
// over it. The caller's final safety pass absorbs that.
const processMessages = (
  messages: IMessage[],
  tokenBudget: number,
  // Appended to any message this call actually shortens. Passed only for attached-file content, and
  // applied here because this is the only place that knows a message was cut: inferring it afterwards
  // by comparing against the originals cannot distinguish a cut file from a whole one whose bytes
  // happen to match a sibling attachment, in either direction.
  { truncationNotice }: { truncationNotice?: string } = {}
): {
  messages: IMessage[];
  removedMessages: Array<{ role: string; tokens: number; priority: number }>;
  // The returned objects this call shortened. Identity is the only reliable signal a message was cut:
  // comparing bytes against the originals cannot tell a cut file from a whole one that happens to
  // match a sibling, and sniffing for the appended notice mistakes a file ending in that text for a
  // cut one. Callers surface mid-message loss from this, since removedMessages stays empty for it.
  truncatedMessages: IMessage[];
} => {
  const describeRemoved = (message: IMessage) => ({
    role: message.role,
    tokens: estimateMessageTokens(message),
    priority: MESSAGE_PRIORITY[message.role as keyof typeof MESSAGE_PRIORITY] ?? 999,
  });

  // Negated rather than `tokenBudget <= 0` so NaN lands here too: every `x > NaN` comparison below is
  // false, so a NaN budget would otherwise reserve everything and silently defeat the whole cap.
  if (!(tokenBudget > 0)) {
    // Only messages that carry content count as a loss. An empty-content message is not a truncation
    // event, and reporting it as one would flip truncationMethod to 'token-budget' on a healthy turn.
    return {
      messages: [],
      removedMessages: messages.filter(m => estimateMessageTokens(m) > 0).map(describeRemoved),
      truncatedMessages: [],
    };
  }

  const messagesWithTokens = messages.map((message, index) => ({
    message,
    tokens: estimateMessageTokens(message),
    priority: MESSAGE_PRIORITY[message.role as keyof typeof MESSAGE_PRIORITY] ?? 999,
    originalIndex: index,
  }));

  // The last N user+assistant exchange pairs are the most recent conversation context and matter
  // most for coherence, so they get first claim on the budget - but only as far as it stretches
  // (see the reservation below). Collected newest-first so the oldest lose out first.
  const PROTECTED_RECENT_PAIRS = 3;
  const protectedIndices: number[] = [];
  let pairsFound = 0;
  for (let i = messagesWithTokens.length - 1; i >= 0 && pairsFound < PROTECTED_RECENT_PAIRS; i--) {
    const role = messagesWithTokens[i].message.role;
    if (role === 'user' || role === 'assistant') {
      protectedIndices.push(i);
      // Count a pair when we find a user message (user comes before assistant in history)
      if (role === 'user') pairsFound++;
    }
  }

  // Reserve protected messages only while they fit, so the reservation can never overshoot the
  // budget. `continue` rather than `break`: one oversized recent message must not block the
  // smaller ones behind it.
  const reservedIndices = new Set<number>();
  const reservedMessages: typeof messagesWithTokens = [];
  let reservedTokens = 0;
  for (const idx of protectedIndices) {
    const item = messagesWithTokens[idx];
    if (reservedTokens + item.tokens > tokenBudget) continue;
    reservedIndices.add(idx);
    reservedMessages.push(item);
    reservedTokens += item.tokens;
  }

  // Keyed on what was actually reserved, so a protected message that missed out rejoins the
  // candidate pool below instead of becoming unselectable.
  const unreservedMessages = messagesWithTokens.filter((_, idx) => !reservedIndices.has(idx));

  // Sort by priority (keep high priority messages)
  // Within same priority, prefer newer messages (higher originalIndex) so oldest get dropped first
  const sortedMessages = [...unreservedMessages].sort((a, b) => {
    if (a.priority !== b.priority) {
      return a.priority - b.priority; // Lower priority number = higher importance
    }
    return b.originalIndex - a.originalIndex; // Same priority: newer first
  });

  // Greedily add complete messages until we hit budget
  const selectedMessages: typeof messagesWithTokens = [...reservedMessages];
  let usedTokens = reservedTokens;

  for (const item of sortedMessages) {
    if (usedTokens + item.tokens <= tokenBudget) {
      selectedMessages.push(item);
      usedTokens += item.tokens;
    }
  }

  const selectedSet = new Set(selectedMessages);
  const removedMessages = messagesWithTokens
    .filter(item => !selectedSet.has(item))
    .map(item => ({
      role: item.message.role,
      tokens: item.tokens,
      priority: item.priority,
    }));

  // If we couldn't fit any messages but have budget, fall back to truncation
  if (selectedMessages.length === 0 && messages.length > 0) {
    const tokensPerMessage = Math.floor(tokenBudget / messages.length);
    // Under 1 token each, truncation yields empty content that providers reject, so drop the
    // messages instead and let the removal reporting below stand.
    if (tokensPerMessage >= 1) {
      const truncatedMessages = messages.map(message => {
        // Held out of the slice so the cut cannot leave a fragment of it behind, then put back after.
        const text = typeof message.content === 'string' ? message.content : null;
        const boundary = truncationNotice && text?.endsWith(ATTACHMENT_END_DELIMITER) ? ATTACHMENT_END_DELIMITER : '';
        const body = boundary && text !== null ? withoutAttachmentEnd(text) : text;
        const upstream = truncationNotice && body !== null ? upstreamNoticeIn(body) : null;
        const source =
          body !== null ? { ...message, content: upstream ? body.slice(0, -upstream.length) : body } : message;
        const truncated = truncateMessageContent(source, tokensPerMessage);
        // Every message reaching this branch gets shortened - it only runs when none of them fit,
        // and the per-message share is at most the budget each one already exceeded. The type check
        // is the real guard: array content truncates by whole blocks and takes no text notice.
        if (!truncationNotice || typeof truncated.content !== 'string') return truncated;
        return { ...truncated, content: truncated.content + (upstream ?? truncationNotice) + boundary };
      });
      return {
        messages: truncatedMessages,
        // Under-reports on purpose: content was cut mid-message but no message was dropped.
        // Reporting these as removed would make truncationRate read 0% next to a truncation flag,
        // so callers surface mid-message loss through truncatedMessages instead.
        removedMessages: [],
        truncatedMessages,
      };
    }
  }

  // Restore original chronological order
  selectedMessages.sort((a, b) => a.originalIndex - b.originalIndex);

  return {
    messages: selectedMessages.map(item => item.message),
    removedMessages,
    truncatedMessages: [],
  };
};

/**
 * Truncation telemetry for one buildAndSortMessages call. Non-nullable here because
 * ContextDebugInfo always carries a real value once assembled; buildAndSortMessages itself
 * returns this or null on its non-positive-budget early exit.
 */
export interface MessageTruncationInfo {
  wasTruncated: boolean;
  originalMessageCount: number;
  truncatedMessageCount: number;
  truncationMethod?: 'priority' | 'token-budget' | 'history-limit';
  removedMessages?: Array<{
    role: string;
    tokens: number;
    priority: number;
  }>;
}

/**
 * Context debug info return type.
 */
export interface ContextDebugInfo {
  contextWindowUsage: {
    contextLimit: number;
    maxOutputTokens: number;
    safeMaxInputTokens: number;
    actualInputTokens: number;
    bufferTokens: number;
    utilizationPercentage: number;
    overflowDetected?: boolean;
    overflowAmount?: number;
  };
  messageTruncation: MessageTruncationInfo;
}

export async function buildAndSortMessages(
  previousMessages: IMessage[],
  fabMessages: IMessage[],
  userPrompt: IMessage[],
  maxInputTokens: number,
  settings: Record<string, string>,
  historyCount: number = 0,
  logger: Logger,
  tokenizer: ITokenizer,
  options: {
    verbose: boolean;
    /**
     * Skip the admin-configured templates this function appends (FormatPromptTemplate, image
     * prompt). They are invisible from the caller's own system-message assembly, so a caller
     * asking for an unadorned completion cannot exclude them any other way.
     */
    skipAdminPromptTemplates?: boolean;
    /**
     * Whether `image_generation` survived into the tool list handed to the model this turn. Absent
     * means "unknown", which suppresses the image prompt: staying quiet costs a hint the model can
     * get from the tool schema anyway, whereas ordering a tool it lacks has no recovery.
     *
     * Independent of `skipAdminPromptTemplates`: that decides whether the admin templates are
     * offered at all, this decides whether the image one is honest on a turn that does get them.
     */
    imageGenerationAvailable?: boolean;
    /**
     * Retention priority for a system message when they do not all fit; lower is kept first. Absent,
     * `undefined` or non-finite sorts last, and ties keep assembly order, so a caller that supplies
     * nothing gets today's array-order behaviour.
     *
     * Selection ONLY - never payload order. The assembled order is prompt-visible, because the
     * Anthropic adapter marks the last system block and everything ahead of it forms the cached
     * prefix, so survivors are re-emitted in the order they arrived.
     *
     * A resolver rather than a field on IMessage: `cache` and `requiresTool` are control-only fields,
     * and the backends that forward IMessage objects largely intact have to strip those explicitly, so
     * a third one would buy that audit again for no gain.
     */
    systemMessagePriority?: (message: IMessage) => number | undefined;
  } = { verbose: false }
): Promise<{
  messages: IMessage[];
  messageTruncation: MessageTruncationInfo | null;
  injectedBlocks: BuilderInjectedBlock[];
}> {
  // Negated like processMessages' budget guard so a NaN lands here rather than sailing past every
  // comparison below.
  if (!(maxInputTokens > 0)) {
    logger.error(`Invalid maxInputTokens: ${maxInputTokens}. Must be greater than 0.`);
    return { messages: [], messageTruncation: null, injectedBlocks: [] };
  }

  const VERBOSE_CHAT_CONTEXT = process.env.VERBOSE_CHAT_CONTEXT !== 'false';

  if (VERBOSE_CHAT_CONTEXT) {
    if (options.verbose) {
      logger.log('\n=== 🤖 Chat Completion Context ===');
      logger.log(`User Prompt: ${userPrompt.length} message(s)`);
      logger.log('\n📚 Context Summary:');
      logger.log(`• History Messages: ${previousMessages.length}`);
      logger.log(`• Knowledge Files: ${fabMessages.filter(m => m.role === 'user').length}`);
      logger.log(`• System Messages: ${fabMessages.filter(m => m.role === 'system').length}`);
      logger.log(`• Max Input Tokens: ${maxInputTokens}`);
    }

    if (options.verbose) {
      logger.log('\n📊 Message Stats:');
      logger.log(`• History Count Setting: ${historyCount}`);
      logger.log(`• Previous Messages: ${previousMessages.length}`);
      logger.log(`• Knowledge Messages: ${fabMessages.length}`);
      logger.log(`• User Prompts: ${userPrompt.length}`);
    }

    const tokenBudget = maxInputTokens - 100; // buffer of 100
    if (options.verbose) {
      logger.log('\n💰 Token Budget:');
      logger.log(`• Available: ${tokenBudget.toLocaleString()}`);

      logger.log('\n=====================================\n');
    }
  }

  let tokenBudget: number = maxInputTokens;
  // Token buffer; see MIN_TOKEN_BUFFER and TOKEN_BUFFER_PERCENTAGE in ./contextBudget for rationale.
  const bufferTokenBudget: number = assemblyTokenBuffer(maxInputTokens);
  tokenBudget = tokenBudget - bufferTokenBudget;

  let userPromptContent: string = '';

  if (userPrompt.length > 0) {
    userPromptContent = Array.isArray(userPrompt[0].content)
      ? JSON.stringify(userPrompt[0].content)
      : userPrompt[0].content || '';
    // countTokens, not encodeTokens().length: a calibrated tokenizer (withTokenEstimateMultiplier) scales
    // only countTokens, and every other source in this budget is charged through it.
    tokenBudget = tokenBudget - (await tokenizer.countTokens(userPromptContent));
  }
  // Everything below divides this figure. Captured before system instructions are charged against it,
  // so the attached-content floor is a share of the whole input budget rather than of whatever the
  // system stack happens to leave behind - which on an 8k window was a minority of it.
  const preSystemBudget = tokenBudget;

  const systemMessages: IMessage[] = [];
  let systemTokenCount: number = 0;

  // Priorities for the messages the two injectors below add. Keyed by reference because that is the
  // only handle on a message this function created itself; identified by length because each injector
  // either prepends exactly one message or returns its input untouched.
  const builderInjectedPriorities = new Map<IMessage, number>();
  // Gate/injection outcome per block, resolved into BuilderInjectedBlock[] once admittedSystemMessages
  // is known below (delivery cannot be decided until then). `message` set means the injector prepended
  // it; absent means declined, with `reason` saying why.
  const injectedBlockGateResults = new Map<
    BuilderInjectedBlockId,
    { message?: IMessage; reason?: BuilderInjectedBlock['reason'] }
  >();

  if (options.skipAdminPromptTemplates) {
    injectedBlockGateResults.set('formatPrompt', { reason: 'mode_skipped' });
    injectedBlockGateResults.set('imagePrompt', { reason: 'mode_skipped' });
  } else {
    if (getSettingsValue('UseFormatPrompt', settings)) {
      const formatPromptTemplate = settings.FormatPromptTemplate;
      const withFormatPrompt = includeHardcodedSystemMessage(fabMessages, formatPromptTemplate);
      if (withFormatPrompt.length > fabMessages.length) {
        builderInjectedPriorities.set(withFormatPrompt[0], FORMAT_PROMPT_PRIORITY);
        injectedBlockGateResults.set('formatPrompt', { message: withFormatPrompt[0] });
      } else {
        injectedBlockGateResults.set('formatPrompt', { reason: 'not_triggered' });
      }
      fabMessages = withFormatPrompt;
    } else {
      injectedBlockGateResults.set('formatPrompt', { reason: 'setting_disabled' });
    }

    if (getSettingsValue('UseImagePrompt', settings)) {
      const withImagePrompt = includeImagePromptSystemMessage(
        fabMessages,
        userPromptContent,
        options.imageGenerationAvailable ?? false
      );
      if (withImagePrompt.length > fabMessages.length) {
        builderInjectedPriorities.set(withImagePrompt[0], IMAGE_PROMPT_PRIORITY);
        injectedBlockGateResults.set('imagePrompt', { message: withImagePrompt[0] });
      } else {
        injectedBlockGateResults.set('imagePrompt', { reason: 'not_triggered' });
      }
      fabMessages = withImagePrompt;
    } else {
      injectedBlockGateResults.set('imagePrompt', { reason: 'setting_disabled' });
    }
  }

  // Artifact guidance comes from the admin-editable `ArtifactEmissionPrompt` system message that the
  // caller injects (see ChatCompletionProcess). A legacy hardcoded artifact prompt used to be injected
  // here too and CONFLICTED with it - it demonstrated `import React, { useState }`, mandated "Tailwind
  // CSS classes only", and said nothing about publishing - so the model followed it and produced
  // non-publishable artifacts. It has been removed so ArtifactEmissionPrompt is the single source of truth.

  // Classifies every non-system fabMessage into exactly one bucket (system messages are handled by
  // systemCandidates below), rather than two positive filters that could both miss a message: a
  // role:user array-content message with no image block (only text, or a tool_use/tool_result/
  // thinking block) used to match neither the old nonImageMessages nor imageMessages filter and
  // vanish with no trace. This is reachable today - extraContextMessages accepts z.array(z.any())
  // content, so a caller can post exactly that shape.
  const imageMessages: IMessage[] = [];
  const nonImageMessages: IMessage[] = [];
  const undeliverableBlockMessages: Array<{ index: number; message: IMessage }> = [];
  const unassignableMessages: Array<{ index: number; message: IMessage }> = [];

  fabMessages.forEach((message, index) => {
    if (message.role === 'system') return; // handled by systemCandidates below
    if (message.role !== 'user') {
      unassignableMessages.push({ index, message });
      return;
    }
    const blocks = message.content;
    if (!Array.isArray(blocks)) {
      nonImageMessages.push(message);
      return;
    }
    if (blocks.length === 0) {
      unassignableMessages.push({ index, message });
      return;
    }
    // Image priority checked first so a block mixing an image with e.g. a tool_result still delivers
    // as an image message rather than being caught by the undeliverable-block bucket below.
    if (blocks.some(isImageBlock)) {
      imageMessages.push(message);
      return;
    }
    if (blocks.every(block => DELIVERABLE_USER_BLOCK_TYPES.has((block as { type?: string })?.type ?? ''))) {
      nonImageMessages.push(message);
      return;
    }
    undeliverableBlockMessages.push({ index, message });
  });

  // Content-free labels (block types, position, est. tokens only - never payload text), matching the
  // no-content-in-logs convention attachmentLabel already follows below.
  const blockTypesLabel = ({ index, message }: { index: number; message: IMessage }): string => {
    const types = Array.isArray(message.content)
      ? Array.from(new Set(message.content.map(block => (block as { type?: string })?.type ?? 'untyped')))
      : [];
    return `message ${index + 1} [${types.join(', ')}] (~${estimateMessageTokens(message)} est. tokens)`;
  };

  if (undeliverableBlockMessages.length > 0) {
    logger.warn(
      `Dropped ${undeliverableBlockMessages.length} user context message(s) carrying block types that cannot ` +
        `be delivered in a user turn: ${undeliverableBlockMessages.map(blockTypesLabel).join(' | ')}. A ` +
        `tool_result supplied here has no tool_use to pair with - replayed history already pairs every ` +
        `tool_use it emits - so it would be stripped as an orphan after assembly; a thinking block is ` +
        `assistant-only and the provider rejects it on a user turn.`
    );
  }
  if (unassignableMessages.length > 0) {
    logger.warn(
      `Ignored ${unassignableMessages.length} context message(s) assembly has no slot for: ` +
        `${unassignableMessages
          .map(
            ({ index, message }) =>
              `message ${index + 1} (role ${message.role}${
                Array.isArray(message.content) && message.content.length === 0 ? ', empty content array' : ''
              })`
          )
          .join(' | ')}. Only system and user messages are assembled from this argument.`
    );
  }

  // Attached content is reserved out of the budget BEFORE system instructions are charged against it,
  // and only on a turn that actually carries a file: with no attachment the reserve is 0 and the cap
  // below is arithmetically the budget the system loop always had, so no second code path is needed to
  // leave an ordinary turn's budget alone. (Which messages fill it still changes - see the skip below.)
  // Same `!(x > 0)` negation as the guards above, so a NaN lands in the zero branch here too.
  const contentReserve =
    !(preSystemBudget > 0) || nonImageMessages.length === 0
      ? 0
      : Math.floor(preSystemBudget * MIN_ATTACHED_CONTENT_TOKEN_ALLOCATION);
  // The cap never falls below the complement of the content floor, so an attachment can squeeze the
  // system budget but not shrink it without limit. It says nothing about any individual message: one
  // larger than the cap is still dropped whole, which the warning below reports.
  const systemTokenCap = Math.max(0, preSystemBudget - contentReserve);

  const systemCandidates = fabMessages.filter(message => message.role === 'system');
  // messageContentText rather than a cast: array content is legal on a system message
  // (extraContextMessages accepts it from the request), and `content as string` leaves an array intact,
  // so estimateTokenLength divided its ELEMENT COUNT by CHARS_PER_TOKEN. A single oversized block
  // measured ~1 token, sailed past the cap for free, and its real weight only surfaced at the
  // tokenizer-accurate safety pass, which shrinks content and history but never system messages - so
  // the attachment paid for it.
  const systemMessageTokens = (message: IMessage): number => estimateTokenLength(messageContentText(message));
  const priorityOf = (message: IMessage): number => {
    const priority = builderInjectedPriorities.get(message) ?? options.systemMessagePriority?.(message);
    return typeof priority === 'number' && Number.isFinite(priority) ? priority : Number.MAX_SAFE_INTEGER;
  };

  // Selection order only; the payload is rebuilt in assembly order below. Sorting a mapped copy keeps
  // the original index available as the tie-break, so equal priorities retain assembly order.
  const admittedSystemMessages = new Set<IMessage>();
  const byRetentionPriority = systemCandidates
    .map((message, index) => ({ message, index }))
    .sort((a, b) => priorityOf(a.message) - priorityOf(b.message) || a.index - b.index);

  for (const { message } of byRetentionPriority) {
    const estimatedTokens = systemMessageTokens(message);
    // Skipped rather than `break`: one oversized prompt used to shut out every message behind it, and
    // since the array arrives in assembly order that meant the tail - the org and per-session prompts.
    if (systemTokenCount + estimatedTokens > systemTokenCap) continue;
    systemTokenCount += estimatedTokens;
    admittedSystemMessages.add(message);
  }

  // Re-filtering the original array is what restores assembly order, so the cached-prefix ordering
  // cannot drift away from the selection logic above.
  systemMessages.push(...systemCandidates.filter(message => admittedSystemMessages.has(message)));

  // Resolved now that delivery is known. Iterates the fixed id list, not injectedBlockGateResults, so
  // a caller-facing consumer always gets a complete two-row inventory even if a gate above never ran.
  const injectedBlocks: BuilderInjectedBlock[] = BUILDER_INJECTED_BLOCK_IDS.map(id => {
    const gateResult = injectedBlockGateResults.get(id);
    if (!gateResult?.message) {
      return { id, injected: false, delivered: false, ...(gateResult?.reason ? { reason: gateResult.reason } : {}) };
    }
    return {
      id,
      injected: true,
      delivered: admittedSystemMessages.has(gateResult.message),
      ...(typeof gateResult.message.content === 'string' ? { content: gateResult.message.content } : {}),
    };
  });

  if (systemCandidates.length > 0 && systemMessages.length === 0) {
    // The one new failure mode this cap introduces, and silence would make it look like a turn that
    // simply had no system instructions.
    logger.warn(
      `No system instructions fit the budget: ${systemCandidates.length} message(s) dropped, cap ` +
        `${systemTokenCap} of ${preSystemBudget} est. tokens (${Math.round((1 - MIN_ATTACHED_CONTENT_TOKEN_ALLOCATION) * 100)}% ` +
        `after the attached-content reserve of ${contentReserve}). Smallest was ` +
        `${Math.min(...systemCandidates.map(systemMessageTokens))} est. tokens.`
    );
  }

  tokenBudget -= systemTokenCount;

  // TODO: also weight previousMessages by cosine score (not just fabMessages) - blocked on not
  // having vectors for previousMessages yet.
  // The historyCount > 0 guard matters: slice(-0) is slice(0), which returns the WHOLE array, so
  // asking for no history used to send all of it. Image models set historyCount to 0 precisely to
  // keep history out of their small context windows.
  const historyMessages = isUnlimitedHistory(historyCount)
    ? previousMessages
    : historyCount > 0
      ? previousMessages.slice(-historyCount * 2)
      : [];
  const totalContentTokens = await calculateTotalTokenLength(nonImageMessages, { estimateOnly: true, tokenizer });
  const totalPreviousTokens = await calculateTotalTokenLength(historyMessages, { estimateOnly: true, tokenizer });
  let processedContentMessages: IMessage[] = [];
  let processedPreviousMessages: IMessage[] = [];

  // Track removed messages for truncation visibility. `contentSqueezed` covers the loss that
  // `allRemovedMessages` structurally cannot: content cut mid-message rather than dropped.
  const allRemovedMessages: Array<{ role: string; tokens: number; priority: number }> = [];
  let contentSqueezed = false;
  const originalTotalMessageCount = historyMessages.length + nonImageMessages.length;

  // Attached-content messages this run shortened, by identity. Every content allocation funnels
  // through recordContentResult so a cut made anywhere - either allocation branch or the final safety
  // pass - is reported, and so `contentSqueezed` reads the structural signal rather than comparing
  // token totals: the appended notice can leave a squeezed message measuring larger than the original.
  const cutContentMessages = new Set<IMessage>();
  // History cut mid-message is a budget loss too. Tracked apart from contentSqueezed so it feeds
  // truncationMethod without firing the attached-content warning, which is about the file only.
  let historyCutMidMessage = false;
  const recordHistoryResult = (result: ReturnType<typeof processMessages>): IMessage[] => {
    allRemovedMessages.push(...result.removedMessages);
    if (result.truncatedMessages.length > 0) historyCutMidMessage = true;
    return result.messages;
  };
  const recordContentResult = (result: ReturnType<typeof processMessages>): IMessage[] => {
    allRemovedMessages.push(...result.removedMessages);
    result.truncatedMessages.forEach(message => cutContentMessages.add(message));
    if (result.removedMessages.length > 0 || result.truncatedMessages.length > 0) contentSqueezed = true;
    return result.messages;
  };

  // Content-free descriptor for logs. Names are read only from the three headers that carry one
  // (see the message builders above), each anchored to a line start so a quoted or bracketed span
  // inside the file's own text cannot be mistaken for a header - a CSV field is quoted as often as
  // not. URL-derived content opens with the fetched page body and has no header at all, so it is
  // labelled positionally rather than by echoing what it contains.
  const attachmentLabel = (message: IMessage, index: number): string => {
    // Array content (e.g. caller-supplied text blocks routed here by the classifier above) has no
    // filename header to find; naming it "attachment N" would misreport a context block as a file.
    if (Array.isArray(message.content)) {
      const types = Array.from(new Set(message.content.map(block => (block as { type?: string })?.type ?? 'untyped')));
      return `context blocks [${types.join(', ')}] (~${estimateMessageTokens(message)} est. tokens)`;
    }
    const head = messageContentText(message).slice(0, ATTACHMENT_LABEL_SCAN_CHARS);
    const named: string[] = [];
    for (const pattern of ATTACHMENT_NAME_HEADERS) {
      // Shared /g regexes carry lastIndex between calls, so reset before each scan.
      pattern.lastIndex = 0;
      for (let match = pattern.exec(head); match; match = pattern.exec(head)) named.push(`"${match[1]}"`);
    }
    return `${named.length ? named.join(', ') : `attachment ${index + 1}`} (~${estimateMessageTokens(message)} est. tokens)`;
  };

  // A windowed request allocates content a floor and gives history the rest; an unwindowed one splits
  // the budget (see KNOWLEDGE_FILE_TOKEN_ALLOCATION in the else branch).
  if (!isUnlimitedHistory(historyCount)) {
    // Content gets whatever history does not need, but never less than the floor. Both the fits and
    // the overflow case run through this one expression: splitting them would put a cliff on the
    // `totalPreviousTokens <= tokenBudget` boundary, where one more token of history flipped content
    // between everything and nothing. Over-reserving here is harmless because history is sized from
    // what content actually consumed, not from this figure.
    const attachedContentTokens = estimateMessagesTokens(nonImageMessages);
    // Negated like the guards at the two layers above, so NaN lands in the zero branch here too. A
    // NaN cannot currently reach this line, but the two idioms sitting side by side invited someone
    // to loosen the ones that are load-bearing.
    // The floor is `contentReserve`, a share of the PRE-system budget, which is the whole point: taking
    // it out of the post-system remainder made the file's share depend on how much the system stack
    // spent, and on an 8k window that left it a third of what the model could actually have carried.
    //
    // Needs no clamp to `tokenBudget`: the cap holds systemTokenCount at or below
    // preSystemBudget - contentReserve, so what survives here is never less than the reserve.
    const contentBudget = !(tokenBudget > 0) ? 0 : Math.max(contentReserve, tokenBudget - totalPreviousTokens);

    // Content first: history's budget depends on what content actually used.
    processedContentMessages = recordContentResult(
      processMessages(nonImageMessages, contentBudget, { truncationNotice: CONTENT_TRUNCATION_NOTICE })
    );

    // Unused reserve flows back, so a small attachment costs history nothing.
    const contentTokensUsed = estimateMessagesTokens(processedContentMessages);

    processedPreviousMessages = recordHistoryResult(processMessages(historyMessages, tokenBudget - contentTokensUsed));

    if (contentSqueezed) {
      // Warned rather than logged because the symptom is a missing answer, not an error: the model
      // says it cannot see the file and the user has no way to tell why.
      logger.warn(
        `Attached content squeezed to fit the token budget: kept ${processedContentMessages.length}/${nonImageMessages.length} message(s), ` +
          `${contentTokensUsed}/${attachedContentTokens} est. tokens (reserved ${contentBudget} of ${tokenBudget} left ` +
          `after system instructions, floor ${contentReserve} = ` +
          `${Math.round(MIN_ATTACHED_CONTENT_TOKEN_ALLOCATION * 100)}% of the ${preSystemBudget} pre-system budget). Affected: ` +
          nonImageMessages.map(attachmentLabel).join(' | ')
      );
    }
    if (totalPreviousTokens > tokenBudget) {
      logger.log(`History exceeds token budget. Truncating history to ${processedPreviousMessages.length} messages.`);
    }
  } else {
    // Check if both fit within the remaining token budget
    if (totalContentTokens + totalPreviousTokens <= tokenBudget) {
      processedContentMessages = recordContentResult(
        processMessages(nonImageMessages, tokenBudget, { truncationNotice: CONTENT_TRUNCATION_NOTICE })
      );

      processedPreviousMessages = recordHistoryResult(processMessages(historyMessages, tokenBudget));
    } else {
      // Both exceed the budget: trim proportionally. See KNOWLEDGE_FILE_TOKEN_ALLOCATION for the split.
      //
      // The floor applies here too, and the two are not comparable by their fractions alone: 70% is a
      // share of what survived the system stack, the floor is a share of the budget before it. Once
      // system instructions approach their cap the floor is the larger of the two, and without it a
      // heavy stack still cut the file on this path. Capped at what content actually wants, so a small
      // attachment does not hold budget away from history.
      const nonImageTokenBudget = Math.min(
        totalContentTokens,
        Math.max(contentReserve, tokenBudget * KNOWLEDGE_FILE_TOKEN_ALLOCATION)
      );
      const previousMessageTokenBudget = tokenBudget - nonImageTokenBudget;

      processedContentMessages = recordContentResult(
        processMessages(nonImageMessages, nonImageTokenBudget, { truncationNotice: CONTENT_TRUNCATION_NOTICE })
      );

      processedPreviousMessages = recordHistoryResult(processMessages(historyMessages, previousMessageTokenBudget));
    }
  }

  // A sliver of a file is worse than none: the model does not recognise it as file content and answers
  // as though nothing was attached. Judged per message rather than on the total, so two attachments
  // each cut to an unusable fragment are both caught - summing them hides exactly that case.
  //
  // Per message is not yet per file: processFabFilesServer combines all plain files into a single
  // message, so three CSVs sharing one message are judged, counted and reported as one. Vectorized
  // and URL content each get their own message and so are judged separately. Real per-file accounting
  // needs block-level bookkeeping through extraction and is tracked separately.
  const fileTokens = (message: IMessage): number => {
    const text = withoutAttachmentEnd(messageContentText(message));
    // No notice is the file's own content, and either kind pushes a sliver over the threshold - the
    // excerpt notice weighs ~101 estimate tokens by itself, half the usability floor. Ours is matched
    // by identity so a file whose text happens to end with that sentence cannot spoof a cut; an
    // upstream notice is structurally ours already, so recognising it by text is enough.
    const notice =
      cutContentMessages.has(message) && text.endsWith(CONTENT_TRUNCATION_NOTICE)
        ? CONTENT_TRUNCATION_NOTICE
        : externalNoticeIn(text);
    return estimateTokenLength(notice ? text.slice(0, -notice.length) : text);
  };
  // Attachments that carried no extractable text are excluded - losing nothing is not a loss, and
  // counting it would report a truncation on a completely healthy turn. URL-derived content is
  // excluded on the same grounds: it rides in this block but is not an attachment, and counting it
  // made the note claim a file was lost on turns where the file arrived whole, or where the prompt
  // carried only a link and no file existed at all. The array-content builders that exist today
  // (processUrlsFromPrompt's image URLs, processFabFilesServer's image blocks) emit image-only
  // arrays, which imageMessages claims before nonImageMessages ever sees them - so nonImageMessages
  // only ever held string content until the classifier above started routing caller-supplied
  // array-content context blocks here too. The string guard excludes those: without it, one could
  // join attachmentsWithContent, get told to the model as an undelivered FILE it never was, and be
  // deleted outright by the sliver rule below.
  const isAttachment = (message: IMessage): boolean =>
    typeof message.content === 'string' && !urlDerivedMessages.has(message) && fileTokens(message) > 0;
  const attachmentsWithContent = nonImageMessages.filter(isAttachment);
  let undeliveredNote: IMessage | null = null;

  // Only a change in what is undelivered is news: the safety pass calls the declaration once per shrink
  // round, so one turn would otherwise log up to five warnings disagreeing about the counts.
  let lastDeclaredCounts = '';

  /**
   * Replaces attachments that arrived too small to be recognised as file content, and declares any
   * dropped whole, with one message saying so. Called by both stages that shrink content: the
   * allocation below, and the final safety pass after it, which can drop an attachment the allocation
   * had delivered.
   *
   * Idempotent, which is what makes the per-round call safe: the note it produced last time is
   * excluded by identity, so it re-judges only real attachments and replaces that note rather than
   * stacking another. It keeps the note in the payload it measures, so the ~100 tokens it costs are
   * counted, not hidden.
   */
  const declareUndeliveredAttachments = (contentMessages: IMessage[]): IMessage[] => {
    if (attachmentsWithContent.length === 0) return contentMessages;

    // Read before the reassignment below, because identity is what retires the previous round's note.
    // Comparing against the new object leaves the old one in place, and a stale note passes isAttachment
    // and so counts as a delivered file - each round then declares one fewer loss than the last, while
    // the payload grows by another ~100-token duplicate of the same sentence.
    const previousNote = undeliveredNote;
    // Counted on the same footing as attachmentsWithContent - same isAttachment predicate on both sides.
    // An attachment carrying no extractable text, or a URL-derived message, is absent from both:
    // counting either as delivered let it stand in for a sibling that was dropped, and the drop then
    // went undeclared.
    const delivered = contentMessages.filter(message => message !== previousNote && isAttachment(message));
    // Computed once: fileTokens re-derives the message text, and the safety pass calls this per round.
    const replaced = new Set(
      delivered.filter(
        message => cutContentMessages.has(message) && fileTokens(message) < MIN_USEFUL_ATTACHED_CONTENT_TOKENS
      )
    );
    const droppedCount = Math.max(0, attachmentsWithContent.length - delivered.length);
    const sliverCount = replaced.size;
    if (droppedCount === 0 && sliverCount === 0) return contentMessages;

    const counts = `${droppedCount}/${sliverCount}`;
    if (counts !== lastDeclaredCounts) {
      lastDeclaredCounts = counts;
      logger.warn(
        `Attached content could not be delivered usefully: ${droppedCount} file(s) dropped whole and ` +
          `${sliverCount} reduced below the ${MIN_USEFUL_ATTACHED_CONTENT_TOKENS}-token minimum worth sending. ` +
          `Context window is too small after system instructions and history. Affected: ` +
          attachmentsWithContent.map(attachmentLabel).join(' | ')
      );
    }
    contentSqueezed = true;
    // Deliberately names no files. Which attachment was lost is not knowable here once processMessages
    // has replaced the objects, and listing all of them let the model disclaim one it did receive.
    undeliveredNote = {
      role: 'user',
      content:
        `${droppedCount + sliverCount} attached file(s) could not be included in this request. After system ` +
        `instructions and conversation history there was too little room left to send a usable amount of their ` +
        `content. The file(s) ARE attached - do not tell the user that no file was provided. Tell them the file ` +
        `could not be read within this model's context window, and suggest a model with a larger context window, ` +
        `a smaller file, or a shorter conversation.`,
    };
    // Everything except the replaced slivers and the note being superseded. Filtering down to the
    // attachments instead also dropped what the note is not about - URL-derived context, attachments with
    // no extractable text - which was masked while the allocation was the only caller, since a turn it
    // dropped nothing on returned early above.
    return [...contentMessages.filter(message => message !== previousNote && !replaced.has(message)), undeliveredNote];
  };

  processedContentMessages = declareUndeliveredAttachments(processedContentMessages);

  // Check if the user prompt contains a tool_result
  const promptHasToolResult = userPrompt.some(
    msg =>
      msg.role === 'user' &&
      Array.isArray(msg.content) &&
      msg.content.some((block: any) => block.type === 'tool_result')
  );

  /**
   * Combines everything into the message array, system first. Sole owner of the ordering: the safety
   * pass below re-assembles the payload several times to measure it, and a second copy of these two
   * orderings would be free to drift from this one. Both the pairing check and the content/history it
   * applies to are read from the arguments, since the pass rewrites both.
   *
   * tool_use blocks must be immediately followed by tool_result blocks, so when history ends with a
   * tool_use and the prompt carries the matching tool_result, other context moves after the prompt to
   * keep the pair adjacent.
   */
  // Gated on the exact survivor predicate declareUndeliveredAttachments already applies, so a message
  // this array still holds is one that really did survive: excludes undeliveredNote by identity (it
  // exists to say content did NOT arrive) and mirrors the cutContentMessages/fileTokens sliver check,
  // even though a sliver never reaches this array today - a future caller of assemble should not have to
  // re-derive that invariant to stay correct.
  const withDeliveredNotice = (message: IMessage): IMessage =>
    typeof message.content === 'string' &&
    message !== undeliveredNote &&
    isAttachment(message) &&
    !(cutContentMessages.has(message) && fileTokens(message) < MIN_USEFUL_ATTACHED_CONTENT_TOKENS)
      ? {
          ...message,
          content: ATTACHMENT_DELIVERED_NOTICE + withoutAttachmentEnd(message.content) + ATTACHMENT_END_DELIMITER,
        }
      : message;

  const assemble = (content: IMessage[], history: IMessage[]): IMessage[] => {
    const deliveredContent = content.map(withDeliveredNotice);
    const lastHistoryMessage = history[history.length - 1];
    const historyEndsWithToolUse =
      lastHistoryMessage?.role === 'assistant' &&
      Array.isArray(lastHistoryMessage.content) &&
      lastHistoryMessage.content.some((block: any) => block.type === 'tool_use');

    return historyEndsWithToolUse && promptHasToolResult
      ? [...systemMessages, ...history, ...userPrompt, ...imageMessages, ...deliveredContent]
      : [...systemMessages, ...history, ...imageMessages, ...deliveredContent, ...userPrompt];
  };

  const messages: IMessage[] = assemble(processedContentMessages, processedPreviousMessages);

  // Budget loss outranks history windowing: reporting 'history-limit' whenever historyCount was
  // finite - which is nearly always - made a file the budget had silently zeroed look identical in
  // telemetry to history being windowed exactly as configured, which is why that bug went unnoticed
  // for so long. `contentSqueezed` is needed alongside allRemovedMessages because content cut
  // mid-message is a budget loss that drops no message and so leaves allRemovedMessages empty.
  // Called on BOTH return paths: the overflow path below returns early, so building this only at
  // the end would report the wrong finalContentMessages for that path.
  const buildDebugInfo = (finalContentMessages: IMessage[]): MessageTruncationInfo => {
    const historyWindowed = previousMessages.length > historyMessages.length;
    const budgetTruncated = allRemovedMessages.length > 0 || contentSqueezed || historyCutMidMessage;
    return {
      wasTruncated: budgetTruncated,
      originalMessageCount: originalTotalMessageCount,
      truncatedMessageCount: processedPreviousMessages.length + finalContentMessages.length,
      truncationMethod: budgetTruncated ? 'token-budget' : historyWindowed ? 'history-limit' : undefined,
      removedMessages: allRemovedMessages.length > 0 ? allRemovedMessages : undefined,
    };
  };

  // Final safety check - validate that messages don't exceed the safe token limit
  // Use actual tokenizer here for accurate count (not estimates) to prevent overflow
  const finalTokenCount = await calculateTotalTokenLength(messages, { estimateOnly: false, tokenizer });
  if (finalTokenCount > maxInputTokens) {
    logger.warn(
      `⚠️ Final message token count (${finalTokenCount}) exceeds maxInputTokens (${maxInputTokens}). Truncating messages.`
    );
    // Shrink content first, then history, re-measuring the real count each round until it fits. One
    // subtraction cannot: the overflow usually lives in history, and an overage measured by the real
    // tokenizer buys less than it looks like when spent against processMessages, which budgets in the
    // character estimate. The notice and the recorder are threaded because this pass really does cut -
    // without them it head-slices a file with nothing appended and reports wasTruncated: false.
    let reducedContentMessages = processedContentMessages;
    let currentTokenCount = finalTokenCount;
    // Null until a round measures one, so the give-up log cannot print a ratio nothing measured.
    let lastRatio: number | null = null;

    // Content is asked to give first, but a round that frees nothing hands over to history rather than
    // retrying forever: processMessages judges against the character estimate, so content that is
    // oversized in real tokens can still look like it fits and come back untouched.
    let contentExhausted = reducedContentMessages.filter(message => message !== undeliveredNote).length === 0;
    for (let round = 0; round < MAX_SAFETY_SHRINK_ROUNDS && currentTokenCount > maxInputTokens; round++) {
      const shrinkingContent = !contentExhausted;
      // Only system messages, images and the user prompt are left, and none is droppable here.
      if (!shrinkingContent && processedPreviousMessages.length === 0) break;

      // The undelivered note is held out of the content slice by identity so the shrink judges only real
      // content; it stays in the assembled payload, so its cost is still measured.
      const before = shrinkingContent
        ? reducedContentMessages.filter(message => message !== undeliveredNote)
        : processedPreviousMessages;
      // Measured on the slice being cut rather than the whole payload: a prose-heavy conversation's
      // overall ratio understates CSV density and under-trims the very slice the round is spending
      // against. Realistic CSV runs about 2.2 chars/token against the estimator's 3.5, prose about 5.6.
      const beforeEstimate = estimateMessagesTokens(before);
      const beforeReal = await calculateTotalTokenLength(before, { estimateOnly: false, tokenizer });
      lastRatio = beforeEstimate > 0 && beforeReal > 0 ? Math.min(8, Math.max(0.25, beforeReal / beforeEstimate)) : 1;
      // No overshoot allowance on top of the conversion: a round that frees too little is corrected by
      // the next one, while asking for more than the overage drops content a smaller cut would have kept.
      const excessInEstimateTokens = Math.ceil((currentTokenCount - maxInputTokens) / lastRatio);
      const budget = Math.max(0, beforeEstimate - excessInEstimateTokens);

      if (shrinkingContent) {
        const reduced = recordContentResult(
          processMessages(before, budget, { truncationNotice: CONTENT_TRUNCATION_NOTICE })
        );
        if (reduced.length < before.length) {
          logger.warn(
            `Final safety pass dropped ${before.length - reduced.length} of ${before.length} ` +
              `attached content message(s) to fit the context window.`
          );
        }
        reducedContentMessages = undeliveredNote ? [...reduced, undeliveredNote] : reduced;
      } else {
        const reduced = processMessages(before, budget);
        // Compared in tokens, not message count: the truncation fallback shrinks messages in place, so a
        // count test reads "same count" as "cannot shrink", discards a real reduction, and sends the
        // still-oversized payload to the throw.
        if (estimateMessagesTokens(reduced.messages) >= beforeEstimate) break;
        logger.warn(
          `Final safety pass also reduced ${before.length} history message(s) to ${reduced.messages.length}: ` +
            `the attached content alone could not absorb the overflow.`
        );
        processedPreviousMessages = recordHistoryResult(reduced);
      }

      // Re-declared every round rather than once at the end, so an attachment this pass drops is named
      // to the model - otherwise it arrives with nothing said and the model denies the file exists, the
      // exact failure this backstop re-entered through last time - and so the note's own ~100 tokens sit
      // inside the count the next round works from.
      reducedContentMessages = declareUndeliveredAttachments(reducedContentMessages);

      const afterTokenCount = await calculateTotalTokenLength(
        assemble(reducedContentMessages, processedPreviousMessages),
        { estimateOnly: false, tokenizer }
      );
      const stalled = afterTokenCount >= currentTokenCount;
      currentTokenCount = afterTokenCount;
      if (stalled) {
        // Content that cannot give any more hands over to history; history that cannot is the end of
        // what this pass can do.
        if (shrinkingContent) contentExhausted = true;
        else break;
      }
    }

    if (currentTokenCount > maxInputTokens) {
      // Deliberately names no single cause: this is reached from four exits (the round cap, content and
      // history both spent, nothing droppable left, history unable to shrink) and only one of them is
      // about system + prompt size. Images are the usual answer when nothing moved at all - they are
      // assembled in at a flat rate and neither branch can touch them - so log the composition instead
      // and let the reader identify which exit it was.
      logger.warn(
        `Final safety pass could not bring the payload under maxInputTokens (${currentTokenCount} > ${maxInputTokens}). ` +
          `Remaining: ${systemMessages.length} system, ${processedPreviousMessages.length} history, ` +
          `${reducedContentMessages.length} content, ${imageMessages.length} image message(s) plus the user prompt` +
          (lastRatio === null
            ? ', with nothing shrinkable to measure.'
            : `, at ${lastRatio.toFixed(2)} real tokens per estimated token.`)
      );
    }

    // Ensure tool_use/tool_result pairing integrity after truncation
    return {
      messages: ensureToolPairingIntegrity(assemble(reducedContentMessages, processedPreviousMessages), logger),
      messageTruncation: buildDebugInfo(reducedContentMessages),
      injectedBlocks,
    };
  }

  const VERBOSE_MESSAGE_BUILDING = process.env.VERBOSE_MESSAGE_BUILDING === 'true';

  if (VERBOSE_MESSAGE_BUILDING) {
    logger.log('=== Verbose Message Building Log ===');
    if (processedPreviousMessages.length < historyMessages.length) {
      logger.log(
        `Truncated ${historyMessages.length - processedPreviousMessages.length} previous messages due to token budget`
      );
    }

    logger.log('\nFinal Combined Messages:');
    messages.forEach((msg, i) => {
      const content = typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content);
      logger.log(`  ${i + 1}. Role: ${msg.role}, Content length: ${content.length}`);
    });

    logger.log(`\nTotal messages: ${messages.length}`);
    logger.log('=== End of Verbose Message Building Log ===');
  }

  // Ensure tool_use/tool_result pairing integrity after any truncation
  return {
    messages: ensureToolPairingIntegrity(messages, logger),
    messageTruncation: buildDebugInfo(processedContentMessages),
    injectedBlocks,
  };
}
