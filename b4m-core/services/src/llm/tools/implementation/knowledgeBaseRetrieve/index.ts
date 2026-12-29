import { ToolDefinition } from '../../base/types';
import { reportFeatureUsed } from '../../../reportFeatureUsed';
import { isObjectIdShaped } from '../../base/objectId';
import { hasLakeArms } from '../../../../dataLakeService/narrowLakeAccessToSession';
import {
  citationTagDescription,
  CitableSource,
  DEFAULT_KB_MAX_RETRIEVES,
  IFabFileDocument,
  isChunkRebuildPending,
  resolveKbToolLimit,
  SupportedFabFileMimeTypes,
} from '@bike4mind/common';
import { filterRetrievalExcluded, isRetrievalExcluded } from '@bike4mind/utils/retrievalExclusion';
import { normalizeId } from '@bike4mind/utils/normalizeId';
import {
  LIBRARY_OFF_NO_LAKE_MESSAGE,
  admittedAttachmentIds,
  resolveOwnerLakeAccess,
  resolveSessionLakeAccess,
  sessionExcludesLibrary,
} from '../../base/resolveSessionLakeAccess';
import {
  lakeMembershipsFrom,
  warnIfManyLakeMemberships,
  type ResolvedLakeAccess,
} from '../../../../dataLakeService/getDynamicDataLakeTags';
import type { ResolvedLakeAccessSet } from '../../../../dataLakeService/narrowLakeAccessToSession';
import { satisfiesMembershipScope } from '../../../../dataLakeService/lakeMembership';
import { datalakeTagsFrom } from '../../../../dataLakeService/getDataLakePrompts';
import {
  defangRetrievedContent,
  documentDateClause,
  renderRetrievedContentBlock,
  toContentLabel,
} from '../../../../dataLakeService/renderRetrievedContentBlock';
import { buildRetrievalConflictSignal, type RetrievalPassage } from '../../../../dataLakeService/retrievalConflictNote';
import { prependRetrievedLakePrompts } from '../retrievedLakePrompts';
import { GROUNDED_NO_INVENTION_RULE } from '../../../prompts';
import { INDEXED_TOOL_CITATION_RULE } from '../../citationNumbering';
import { attributeAccessedLakeIds, citableOriginFor } from '../../../../dataLakeService/attributeAccessedLakes';
import { recordLakeAccessEvent } from '../../../../dataLakeService/recordLakeAccessEvent';

interface KnowledgeBaseRetrieveParams {
  file_id?: string;
  tags?: string[];
  query?: string;
  max_chars?: number;
  offset?: number;
  start_slide?: number;
}

const DEFAULT_MAX_CHARS = 8000;
const ABSOLUTE_MAX_CHARS = 16000;

// Chunk paging for the per-file read below. The character budget is what normally ends the walk; the
// page cap is a backstop for a file of many near-empty chunks, which would satisfy no budget.
const KB_RETRIEVE_CHUNK_PAGE_SIZE = 50;
const KB_RETRIEVE_MAX_CHUNK_PAGES = 200;

// Furthest character position a ranged read may start from. Reaching it means hydrating every chunk
// before it, so it bounds the walk a single call can ask for.
const MAX_RANGE_OFFSET = 1_000_000;

// Slide decks are chunked from `Slide N: <text>` lines (see extractPptxSlideTexts in fab-pipeline,
// which also defuses the same shape inside slide text). `\s` rather than a space: the chunker splits
// on whitespace, so a marker can straddle two chunks, which this reader joins with '\n'.
const SLIDE_MARKER_RE = /(?<=^|\s)Slide\s(\d+):\s/g;
// Longer than any marker plus the whitespace before it, so a marker cut by a chunk seam is rescanned.
const SLIDE_MARKER_TAIL = 32;

interface SlideMarker {
  at: number;
  end: number;
  slide: number;
}

/** Markers at or after `from`, matched against the whole text so the lookbehind sees the real preceding character. */
function slideMarkersIn(text: string, from = 0): SlideMarker[] {
  const re = new RegExp(SLIDE_MARKER_RE);
  re.lastIndex = from;
  const markers: SlideMarker[] = [];
  for (let m = re.exec(text); m; m = re.exec(text)) {
    markers.push({ at: m.index, end: m.index + m[0].length, slide: Number(m[1]) });
  }
  return markers;
}

/**
 * Slide numbers first completed by `text`, read as the continuation of earlier text whose tail is
 * `carry`. Returns the carry for the next call, so a marker split across two reads counts once.
 */
function slidesAfter(carry: string, text: string): { slides: number[]; carry: string } {
  const joined = carry ? `${carry}\n${text}` : text;
  const slides = slideMarkersIn(joined)
    .filter(m => m.end > carry.length)
    .map(m => m.slide);
  return { slides, carry: joined.slice(-SLIDE_MARKER_TAIL) };
}

/**
 * The first and last slide a `[start, end)` window of deck text touches, or undefined if it holds none.
 * `lastAt` is where the last slide begins, so a caller can tell whether it began inside the window.
 */
function slideSpan(
  markers: SlideMarker[],
  start: number,
  end: number
): { first: number; last: number; lastAt: number } | undefined {
  const touched = markers.filter(m => m.at < end);
  const before = touched.filter(m => m.at <= start).at(-1);
  const inside = touched.filter(m => m.at > start);
  const first = before ?? inside[0];
  if (!first) return undefined;
  const last = inside.at(-1) ?? first;
  return { first: first.slide, last: last.slide, lastAt: last.at };
}

/**
 * A directly-fetched file is eligible for retrieval only when it is live (not deleted/
 * archived) and not retrieval-excluded. Fail-closed: any excluded file reads as
 * not-found so a direct id probe leaks no existence. Shared by both direct-fetch sites.
 */
function isLiveVisibleFile(
  file: IFabFileDocument | null | undefined,
  retrievalFilter: Parameters<typeof isRetrievalExcluded>[1]
): file is IFabFileDocument {
  return !!file && !file.deletedAt && !file.archivedAt && !isRetrievalExcluded(file, retrievalFilter);
}

export const knowledgeBaseRetrieveTool: ToolDefinition = {
  name: 'retrieve_knowledge_content',
  implementation: context => {
    // Per-completion retrieve counter (closure created once per completion). Since
    // search_knowledge_base now returns passage content inline, retrieval is rarely needed;
    // eager models still over-retrieve, so cap it and steer them back to composing.
    let retrieveCallCount = 0;
    const MAX_RETRIEVES = resolveKbToolLimit(context.sessionKbMaxRetrieves, DEFAULT_KB_MAX_RETRIEVES);
    // Ranged file_id reads follow this tool's own "More follows" hint through one document, so they
    // draw on a separate cap; the hint is withheld once that cap is spent.
    let rangedReadCount = 0;
    const MAX_RANGED_READS = 4;
    // Per-completion set of `datalake:` tags whose lake prompt has already been injected this turn,
    // so multiple retrieve calls never restate the same lake's instructions (#1108).
    const injectedLakeTags = new Set<string>();
    return {
      toolFn: async value => {
        const params = value as KnowledgeBaseRetrieveParams;
        await context.onStart?.('retrieve_knowledge_content', params);
        const { file_id, tags, query, max_chars, offset, start_slide } = params;
        // A position only means something inside one file, so the range applies to file_id reads alone.
        const ranged = !!file_id && (typeof offset === 'number' || typeof start_slide === 'number');
        const startSlide = typeof start_slide === 'number' ? Math.max(1, Math.floor(start_slide)) : undefined;
        const charBudget = Math.min(max_chars ?? DEFAULT_MAX_CHARS, ABSOLUTE_MAX_CHARS);

        if (ranged) {
          rangedReadCount++;
          if (rangedReadCount > MAX_RANGED_READS) {
            context.logger.log(
              `Knowledge Retrieve: ranged read #${rangedReadCount} capped, instructing model to answer`
            );
            return (
              `You have already read ${MAX_RANGED_READS} document ranges and they are in the conversation above. ` +
              `STOP retrieving and compose your complete answer NOW from what you have.`
            );
          }
        } else if (++retrieveCallCount > MAX_RETRIEVES) {
          context.logger.log(`📖 Knowledge Retrieve: call #${retrieveCallCount} — capped, instructing model to answer`);
          return (
            `You have already retrieved ${MAX_RETRIEVES} documents and the content is in the conversation above. ` +
            `STOP retrieving and compose your complete answer NOW from what you have.`
          );
        }

        context.logger.log('Knowledge Retrieve: params', {
          file_id,
          tags,
          queryLength: query?.length ?? 0,
          max_chars: charBudget,
        });

        if (!file_id && !tags?.length && !query) {
          return 'Error: You must provide at least one of file_id, tags, or query.';
        }

        if (!context.db.fabfiles) {
          context.logger.error('❌ Knowledge Retrieve: fabfiles repository not available');
          // Nothing below this line can run without fabfiles, so this is a genuine failure,
          // not an abstain (mirrors the same guard in knowledgeBaseSearch).
          await context.statusUpdate({
            promptMeta: {
              retrieval: { attempted: true, outcome: 'failed', surfaces: ['knowledgeBaseRetrieve'], dataLakeTags: [] },
            },
          });
          return 'Knowledge base retrieval is not available at this time.';
        }

        // Guard the METHODS, not just the repository: a host can wire a partial `fabfilechunks` and a
        // truthiness check would pass it straight through to a TypeError mid-retrieval.
        const chunkRepo = context.db.fabfilechunks;
        if (!chunkRepo?.findTextsByFabFileId || !chunkRepo?.countByFabFileId) {
          context.logger.error('❌ Knowledge Retrieve: fabfilechunks paged text reader not available');
          await context.statusUpdate({
            promptMeta: {
              retrieval: { attempted: true, outcome: 'failed', surfaces: ['knowledgeBaseRetrieve'], dataLakeTags: [] },
            },
          });
          return 'Knowledge base retrieval is not available at this time (chunk reader unavailable).';
        }

        // Generic retrieval exclusion (opt-in). Path A below bypasses fabfiles.search entirely,
        // so the query-builder exclusion never runs on it - we apply the SAME predicate in memory
        // here (shared source of truth: isRetrievalExcluded) so an excluded file can't be pulled
        // by a direct id probe on either the owned or shared branch. Fail-closed.
        const retrievalFilter = context.retrievalFilter ?? {};

        // Agent-scoped KB restriction (see KbScope). One shared not-found message for
        // out-of-scope, excluded, and genuinely-missing ids: distinguishing them would be an
        // existence oracle for files outside the scope (tool params arrive from the
        // conversation, so an end-user can probe arbitrary ids through the model).
        const scope = context.kbScope;
        const notFoundMsg = (id: string) =>
          `No document found with ID "${id}". The file may not exist or you may not have access to it. Try using search_knowledge_base to find the correct file ID.`;
        if (scope && scope.fileIds.length === 0) {
          await context.statusUpdate({
            promptMeta: {
              retrieval: {
                attempted: true,
                outcome: 'no_lakes',
                surfaces: ['knowledgeBaseRetrieve'],
                dataLakeTags: [],
              },
            },
          });
          return file_id ? notFoundMsg(file_id) : 'No documents found matching your request in your knowledge base.';
        }

        try {
          // Memoized per call so each path resolves lake access at most once: the owner-wide set feeds
          // chip and audit attribution below, and dynamicAccess() (Path A's shared-file fallback,
          // Path B's search) narrows that same promise to the session instead of re-resolving it.
          let ownerAccessPromise: Promise<ResolvedLakeAccessSet> | undefined;
          const ownerAccess = () => (ownerAccessPromise ??= resolveOwnerLakeAccess(context));
          // Narrowed INSIDE the chain so the memo stays a Promise (it is shared by several later
          // awaits) and so every consumer sees the session-scoped set, not the owner-wide one.
          let dynamicAccessPromise: Promise<ResolvedLakeAccessSet> | undefined;
          const dynamicAccess = () => (dynamicAccessPromise ??= resolveSessionLakeAccess(context, ownerAccess));

          let files: IFabFileDocument[] = [];
          // Library off: only lake members, plus what the user attached, may be opened. The
          // not-found wording stays identical so an id probe cannot tell "off" from "missing".
          const excludesLibrary = await sessionExcludesLibrary(context, ownerAccess);
          const attachedFileIds = new Set(context.attachedFileIds ?? []);

          // Path A: direct file_id lookup
          if (file_id) {
            // The model composes this id from conversation text, so it is routinely not an id at
            // all - a filename token, an arXiv number. Mongoose casts `_id` and throws a CastError
            // on those, and the catch below would then report a bad tool argument as a retrieval
            // OUTAGE. Check the shape first and answer it as the single-file miss it is: same
            // message and same 'ok' outcome as an out-of-scope or genuinely-missing id, which also
            // tightens the existence-oracle invariant the branches below are careful about -
            // "not even well-formed" is no longer distinguishable from "not found".
            if (!isObjectIdShaped(file_id)) {
              context.logger.log('📖 Knowledge Retrieve: file_id is not an ObjectId, answering as not-found', {
                file_id,
              });
              await context.statusUpdate({
                promptMeta: {
                  retrieval: { attempted: true, outcome: 'ok', surfaces: ['knowledgeBaseRetrieve'], dataLakeTags: [] },
                },
              });
              return notFoundMsg(file_id);
            }

            if (scope) {
              // Positive membership assertion BEFORE any DB lookup: an out-of-scope id never
              // touches the database, and the owner/shared access machinery below (including
              // getDynamicDataLakeAccess) is unreachable on this branch. Scope membership IS
              // the authorization - the agent owner curated these files for this audience.
              if (!scope.fileIds.includes(file_id)) {
                // 'ok' not 'no_lakes': this is a single-file miss, not a "no lakes in scope"
                // surface-wide state - the notFoundMsg wording is unchanged either way, so
                // recording this server-side telemetry write creates no existence-oracle leak.
                await context.statusUpdate({
                  promptMeta: {
                    retrieval: {
                      attempted: true,
                      outcome: 'ok',
                      surfaces: ['knowledgeBaseRetrieve'],
                      dataLakeTags: [],
                    },
                  },
                });
                return notFoundMsg(file_id);
              }
              const scopedFile = await context.db.fabfiles.findById(file_id);
              if (isLiveVisibleFile(scopedFile, retrievalFilter)) {
                files = [scopedFile];
              }
            } else {
              // Try owned file first (fast path)
              // Library off: an owned file is still reachable when it is attached or in a session lake,
              // so it takes the same lake-arm check as a shared one below instead of this fast path.
              const ownedFile = excludesLibrary
                ? null
                : await context.db.fabfiles.findByIdAndUserId(file_id, context.userId);
              if (ownedFile) {
                // An excluded owned file is treated as not-found (falls through to the message
                // below), so a direct id probe leaks nothing - not even that the file exists.
                if (!isRetrievalExcluded(ownedFile, retrievalFilter)) {
                  files = [ownedFile];
                }
              } else {
                // Fallback: file may be accessible via data lake or sharing - fetch by ID
                // without ownership filter, then verify access via data lake tags, prefixes, or group sharing
                const sharedFile = await context.db.fabfiles.findById(file_id);
                if (isLiveVisibleFile(sharedFile, retrievalFilter)) {
                  const { dataLakeTags, dataLakeTagPrefixes, lakes } = await dynamicAccess();
                  const fileTags = sharedFile.tags?.map(t => t.name) || [];
                  const hasMetaTagAccess = dataLakeTags.some(dlt => fileTags.includes(dlt));
                  const hasPrefixAccess = dataLakeTagPrefixes.some(p => fileTags.some(t => t.startsWith(p)));
                  // A dynamic lake's prefix arm, mirroring what search now matches (#2243): without
                  // this, a prefix-only member the caller reached through search_knowledge_base
                  // could not be opened by retrieve_knowledge_content - a file returned by search
                  // but then denied. Anchored to that lake's creator, never the caller, matching
                  // buildDataLakeMembershipFilter exactly (see satisfiesMembershipScope).
                  const hasMembershipAccess = lakeMembershipsFrom(lakes).some(m =>
                    satisfiesMembershipScope(m, sharedFile)
                  );
                  const hasShareAccess = sharedFile.users?.some(
                    (u: { userId: string; permissions: string[] }) =>
                      u.userId === context.userId && u.permissions?.some(p => p === 'read' || p === 'write')
                  );
                  const userGroups = context.user.groups || [];
                  const hasGroupAccess =
                    userGroups.length > 0 &&
                    sharedFile.groups?.some(
                      (g: { groupId: string; permissions: string[] }) =>
                        userGroups.includes(g.groupId) && g.permissions?.some(p => p === 'read' || p === 'write')
                    );
                  const hasLakeAccess = hasMetaTagAccess || hasPrefixAccess || hasMembershipAccess;
                  const hasLibraryAccess = sharedFile.userId === context.userId || hasShareAccess || hasGroupAccess;
                  if (hasLakeAccess || (hasLibraryAccess && (!excludesLibrary || attachedFileIds.has(file_id)))) {
                    files = [sharedFile];
                  }
                }
              }
            }

            if (files.length === 0) {
              // Ran to completion (owned/shared/scoped access checks all executed) and legitimately
              // resolved to nothing - the mirror-image of the Path B zero-match case below, not a
              // "never attempted" state (#1971 review).
              await context.statusUpdate({
                promptMeta: {
                  retrieval: { attempted: true, outcome: 'ok', surfaces: ['knowledgeBaseRetrieve'], dataLakeTags: [] },
                },
              });
              return notFoundMsg(file_id);
            }
          }

          // Path B: tag/query-based search
          if (files.length === 0 && (tags?.length || query)) {
            let searchResults;
            if (scope) {
              // Scoped: restrictToFileIds is the sole authority (skipOwnership - curated
              // files match even when owned by another user, matching Path A's
              // membership-is-authorization). No owner/shared/org expansion and no
              // data-lake resolution on this branch.
              searchResults = await context.db.fabfiles.search(
                context.userId,
                query || '',
                { tags: tags || [], shared: false, restrictToFileIds: scope.fileIds },
                { page: 1, limit: 5 },
                { by: 'fileName', direction: 'asc' },
                {
                  textSearch: true,
                  includeShared: false,
                  userGroups: [],
                  skipOwnership: true,
                  excludeContent: true, // Content fetched via chunks below, not the document field
                  ...retrievalFilter,
                }
              );
            } else {
              const { dataLakeTags, dataLakeTagPrefixes, lakes } = await dynamicAccess();
              const lakeMemberships = lakeMembershipsFrom(lakes);
              const admitFileIds = admittedAttachmentIds(context, excludesLibrary);
              if (
                excludesLibrary &&
                !hasLakeArms({ dataLakeTags, dataLakeTagPrefixes, lakeMemberships }) &&
                !admitFileIds.length
              ) {
                return LIBRARY_OFF_NO_LAKE_MESSAGE;
              }
              warnIfManyLakeMemberships(lakeMemberships, context.logger, 'retrieve_knowledge_content');
              searchResults = await context.db.fabfiles.search(
                context.userId,
                query || '',
                { tags: tags || [], shared: false },
                { page: 1, limit: 5 },
                { by: 'fileName', direction: 'asc' },
                {
                  textSearch: true,
                  includeShared: true,
                  userGroups: context.user.groups || [],
                  dataLakeTags,
                  dataLakeTagPrefixes, // Static-registry (open) prefixes — match shared KB files
                  lakeMemberships, // Dynamic-lake arms, each anchored to that lake's creator
                  restrictToDataLake: excludesLibrary,
                  admitFileIds,
                  excludeContent: true, // Content fetched via chunks below, not the document field
                  // Retrieval exclusion (opt-in) - best-effort DB pre-filter; authoritative pass below. No-op when unset.
                  ...retrievalFilter,
                }
              );
            }
            // Authoritative exclusion pass on top of the DB pre-filter (see filterRetrievalExcluded).
            files = filterRetrievalExcluded(searchResults.data, retrievalFilter);

            if (files.length === 0) {
              const searchDesc = [query && `query "${query}"`, tags?.length && `tags [${tags.join(', ')}]`]
                .filter(Boolean)
                .join(' and ');
              // This search is over file NAME/TAGS/NOTES, not content, so a freshly attached file
              // whose metadata does not match the query lands here even though its raw content is
              // already in the prompt - the caller cannot tell which specific file that is from a
              // metadata miss alone, so the note stays generic (see attachmentInlineNotice in
              // knowledgeBaseSearch for the sibling case where the matched file IS identifiable).
              const inlinedCount = context.inlinedAttachmentIds?.length ?? 0;
              const inlinedNote = inlinedCount
                ? ` ${inlinedCount} file(s) attached to this conversation may not be indexed for search yet - if so, their content was already included directly in the conversation above; answer from that instead of reporting them as inaccessible.`
                : '';
              // Ran to completion (the search itself succeeded) and legitimately found no
              // matching documents - must be distinguishable from "never asked" (#1867 review).
              await context.statusUpdate({
                promptMeta: {
                  retrieval: { attempted: true, outcome: 'ok', surfaces: ['knowledgeBaseRetrieve'], dataLakeTags: [] },
                },
              });
              return `No documents found matching ${searchDesc}. Try broadening your search with search_knowledge_base.${inlinedNote}`;
            }
          }

          // Fetch chunks for each file, respecting char budget
          let totalCharsUsed = 0;
          const sections: string[] = [];
          // Pre-defang `content`, which is the same bytes modulo the defang's leading spaces.
          const conflictPassages: RetrievalPassage[] = [];
          const retrievedFiles: IFabFileDocument[] = [];
          const zeroChunkFiles: IFabFileDocument[] = [];

          for (const file of files) {
            if (totalCharsUsed >= charBudget) break;

            // The stored passages may predate the file's current text, so report it as still indexing.
            if (isChunkRebuildPending(file.chunkRebuildRequestedAt)) {
              zeroChunkFiles.push(file);
              continue;
            }

            const remainingBudget = charBudget - totalCharsUsed;

            // Page the chunks and stop as soon as this file's share of the budget is met. Reading every
            // chunk of the file and then slicing hydrated the whole document to throw most of it away.
            const isDeck = file.mimeType === SupportedFabFileMimeTypes.PPTX;
            const rangeLabel = `${toContentLabel(file.fileName)} (ID: ${file.id})`;
            const rangeMiss = async (message: string) => {
              await context.statusUpdate({
                promptMeta: {
                  retrieval: { attempted: true, outcome: 'ok', surfaces: ['knowledgeBaseRetrieve'], dataLakeTags: [] },
                },
              });
              return message;
            };
            if (ranged && startSlide !== undefined && !isDeck) {
              return rangeMiss(`${rangeLabel} is not a slide deck, so start_slide does not apply. Use offset instead.`);
            }
            const offsetStart = Math.max(0, Math.floor(offset ?? 0));
            if (ranged && startSlide === undefined && offsetStart > MAX_RANGE_OFFSET) {
              return rangeMiss(
                `Offset ${offsetStart} is beyond ${MAX_RANGE_OFFSET}, the furthest position this tool reads from.`
              );
            }
            // `joined` mirrors the chunks joined by '\n', so offsets index the same text a reader sees.
            let joined = '';
            let windowStart: number | undefined = !ranged ? 0 : startSlide === undefined ? offsetStart : undefined;
            const markers: SlideMarker[] = [];
            // Slide numbers past the delivered window: they count toward the total only.
            const unreadSlides: number[] = [];
            let unreadCarry = '';
            let unreadChunks = 0;
            let chunksRead = 0;
            let cursor: string | undefined;
            let hitPageCap = false;
            // A start_slide search that passed MAX_RANGE_OFFSET without finding its slide.
            let searchCapped = false;
            // Set only on the short-page exit, which PROVES the walk reached the end of the file: unlike
            // the vector reader, findTextsByFabFileId applies no filter, so a partial page means there is
            // nothing left. That makes the count query below redundant on the common path.
            let exhausted = false;
            for (let page = 0; page < KB_RETRIEVE_MAX_CHUNK_PAGES; page++) {
              const rows = await chunkRepo.findTextsByFabFileId(file.id, {
                limit: KB_RETRIEVE_CHUNK_PAGE_SIZE,
                afterChunkId: cursor,
              });
              if (rows.length === 0) {
                exhausted = true;
                break;
              }
              // Set AFTER the fetch and the empty-break, so a last page that turns out to hold nothing
              // does not leave the flag standing. It reads as "the cap is what stopped a walk that had
              // more to read", which is the only thing the label below may claim. Setting it before the
              // fetch left correctness resting on the `leftUnread` gate, and a later refactor of that
              // gate would silently re-open the false positive.
              if (page === KB_RETRIEVE_MAX_CHUNK_PAGES - 1) hitPageCap = true;

              const nextCursor = rows[rows.length - 1].id;
              if (cursor !== undefined && !(nextCursor > cursor)) {
                throw new Error(
                  `[knowledgeBaseRetrieve] chunk cursor failed to advance past ${cursor} for file ${file.id}`
                );
              }
              cursor = nextCursor;

              let budgetMet = false;
              let lastRead = rows[0];
              for (const row of rows) {
                chunksRead++;
                lastRead = row;
                // Re-scan a short tail too, so a marker split across the chunk boundary is still found.
                const scanFrom = Math.max(0, joined.length - SLIDE_MARKER_TAIL);
                joined += (chunksRead > 1 ? '\n' : '') + row.text;
                if (isDeck) {
                  for (const m of slideMarkersIn(joined, scanFrom)) {
                    if (!markers.length || m.at > markers[markers.length - 1].at) markers.push(m);
                  }
                }
                // `>=`: a slide with no text has no marker, so asking for it starts at the next one.
                if (windowStart === undefined && startSlide !== undefined) {
                  windowStart = markers.find(m => m.slide >= startSlide)?.at;
                }
                if (windowStart === undefined && joined.length > MAX_RANGE_OFFSET) {
                  searchCapped = true;
                  break;
                }
                if (windowStart !== undefined && joined.length >= windowStart + remainingBudget) {
                  budgetMet = true;
                  break;
                }
              }
              if (budgetMet && isDeck) {
                unreadCarry = joined.slice(-SLIDE_MARKER_TAIL);
                for (const row of rows.slice(rows.indexOf(lastRead) + 1)) {
                  unreadChunks++;
                  const scan = slidesAfter(unreadCarry, row.text);
                  unreadSlides.push(...scan.slides);
                  unreadCarry = scan.carry;
                }
              }
              if (searchCapped) {
                hitPageCap = false;
                break;
              }
              if (budgetMet) {
                hitPageCap = false;
                break;
              }
              if (rows.length < KB_RETRIEVE_CHUNK_PAGE_SIZE) {
                hitPageCap = false;
                exhausted = true;
                break;
              }
            }

            if (chunksRead === 0) {
              context.logger.log(`📖 Knowledge Retrieve: No chunks for file ${file.fileName} (${file.id})`);
              zeroChunkFiles.push(file);
              continue;
            }

            // A ranged deck read that stopped at the budget walks on, text unkept, only to learn the slide
            // count. A plain head read skips the walk and reports its span without a total.
            let deckTotalKnown = exhausted;
            if (ranged && isDeck && !exhausted && !hitPageCap && windowStart !== undefined) {
              let scanCursor = cursor;
              for (let page = 0; page < KB_RETRIEVE_MAX_CHUNK_PAGES; page++) {
                const rows = await chunkRepo.findTextsByFabFileId(file.id, {
                  limit: KB_RETRIEVE_CHUNK_PAGE_SIZE,
                  afterChunkId: scanCursor,
                });
                if (rows.length === 0) {
                  deckTotalKnown = true;
                  break;
                }
                const nextCursor = rows[rows.length - 1].id;
                if (scanCursor !== undefined && !(nextCursor > scanCursor)) break;
                scanCursor = nextCursor;
                for (const row of rows) {
                  unreadChunks++;
                  const scan = slidesAfter(unreadCarry, row.text);
                  unreadSlides.push(...scan.slides);
                  unreadCarry = scan.carry;
                }
                if (rows.length < KB_RETRIEVE_CHUNK_PAGE_SIZE) {
                  deckTotalKnown = true;
                  break;
                }
              }
            }
            const slideCount = Math.max(0, ...markers.map(m => m.slide), ...unreadSlides);

            if (ranged && windowStart === undefined) {
              return rangeMiss(
                searchCapped
                  ? `Slide ${startSlide} was not found in the first ${MAX_RANGE_OFFSET} characters of ${rangeLabel}, which is as far as this tool reads.`
                  : slideCount > 0
                    ? `Slide ${startSlide} is past the last slide with text in ${rangeLabel} (slide ${slideCount}). Retry with start_slide between 1 and ${slideCount}.`
                    : `Slide ${startSlide} was not found in ${rangeLabel}. Use offset instead.`
              );
            }
            if (ranged && windowStart !== undefined && windowStart >= joined.length) {
              return rangeMiss(
                exhausted
                  ? `Offset ${windowStart} is past the end of ${rangeLabel}, which has ${joined.length} characters. Retry with an offset below ${joined.length}.`
                  : `Offset ${windowStart} is past the first ${joined.length} characters of ${rangeLabel}, which is as far as this tool reads.`
              );
            }

            const start = windowStart ?? 0;
            const content = joined.slice(start, start + remainingBudget);
            const end = start + content.length;
            const truncated = joined.length > end;

            // The file's real chunk count, not the number this loop happened to read: after paging,
            // reporting chunks-read as "Chunks" would tell the model a partial file was the whole one.
            // Skipped when the walk exhausted the file, where chunksRead already IS that count - which is
            // the normal shape for a file inside the budget, and this runs once per delivered file.
            // A deck walk that reached the end has counted the rest, so it is skipped there too.
            const totalChunks = exhausted
              ? chunksRead
              : deckTotalKnown
                ? chunksRead + unreadChunks
                : await chunkRepo.countByFabFileId(file.id);
            const fileTags = file.tags?.map(t => t.name).join(', ') || 'none';
            const leftUnread = chunksRead < totalChunks;
            const chunkLabel = leftUnread ? `${totalChunks} (${chunksRead} read)` : `${totalChunks}`;
            // Name the actual reason. A file of many tiny chunks can exhaust the page cap without ever
            // filling the budget, and reporting that as a budget truncation sends a reader looking at
            // max_chars for a limit that had nothing to do with it. Gated on leftUnread as well: a file
            // that ends exactly ON the last allowed page was delivered whole, and calling that a
            // truncation is the same cry-wolf defect in the other direction.
            const charLabel =
              hitPageCap && leftUnread
                ? `${content.length} (truncated at the chunk-page cap)`
                : truncated || leftUnread
                  ? `${content.length} (truncated at budget)`
                  : `${content.length}`;

            const moreFollows = truncated || leftUnread;
            const span = isDeck ? slideSpan(markers, start, end) : undefined;
            let rangeLines = '';
            if (span) {
              const of = deckTotalKnown ? ` of ${slideCount}` : '';
              rangeLines += `Slides: ${span.first}-${span.last}${of}\n`;
            }
            if (start > 0 || moreFollows) {
              rangeLines += `Range: characters ${start}-${end}`;
              if (moreFollows) {
                // Reads must start at or below the cap, so past it the resume is the cap itself.
                const nextOffset = Math.min(end, MAX_RANGE_OFFSET);
                if (start >= MAX_RANGE_OFFSET) {
                  rangeLines += `. Reading stops here: ${MAX_RANGE_OFFSET} is the furthest position this tool reads from`;
                } else if (rangedReadCount >= MAX_RANGED_READS) {
                  rangeLines += `. More follows, but the range-read limit for this answer is spent: answer from what you have`;
                } else {
                  // Only a slide that began inside this window: restarting the one it began in would re-read it.
                  const slideResume = span && span.lastAt > start && span.lastAt <= MAX_RANGE_OFFSET;
                  const resume = slideResume
                    ? `start_slide=${span.last} or offset=${nextOffset}`
                    : `offset=${nextOffset}`;
                  rangeLines += `. More follows: call again with file_id and ${resume}`;
                  if (end > MAX_RANGE_OFFSET) {
                    rangeLines += `. Reads must start at or below ${MAX_RANGE_OFFSET}`;
                  }
                }
              }
              rangeLines += '\n';
            }

            // Untrusted on every part that comes from the document, not just the body: the file
            // name and tag list are attacker-influenced too, and a newline in either would carry a
            // forged marker into the header lines. See renderRetrievedContentBlock.
            //
            // Dated only from `documentDate` - the document's OWN vintage, captured at ingest
            // (#3048) - and silently undated otherwise. Never from `file.createdAt`, which is when
            // the file was uploaded: heading a decade-old document with last week's date is a claim
            // the model has no way to discount (#3047).
            sections.push(
              `### ${toContentLabel(file.fileName)} (ID: ${file.id})${documentDateClause(file.documentDate)}\n` +
                `Tags: ${toContentLabel(fileTags)}\n` +
                `Chunks: ${chunkLabel} | Characters: ${charLabel}\n` +
                rangeLines +
                // Deliberately a literal, not RETRIEVED_SECTION_SEPARATOR: this rule divides one
                // file's metadata from its body, while that constant joins one section to the next.
                // Same glyph, different jobs - they are free to diverge.
                `---\n` +
                defangRetrievedContent(content)
            );

            conflictPassages.push({ fabFileId: file.id, text: content });
            totalCharsUsed += content.length;
            retrievedFiles.push(file);
          }

          if (retrievedFiles.length === 0) {
            // Ran to completion (documents were located) and legitimately found no stored text -
            // must be distinguishable from "never asked" (#1867). No prior statusUpdate call
            // exists on this branch; dataLakeTags is left empty, matching the success path below,
            // rather than paying a session lake-access resolution (dynamicAccess()) just to stamp it.
            await context.statusUpdate({
              promptMeta: {
                retrieval: {
                  attempted: true,
                  outcome: 'ok',
                  surfaces: ['knowledgeBaseRetrieve'],
                  dataLakeTags: [],
                },
              },
            });
            // A file already inlined into this turn's prompt (attached but still chunking) has its
            // content in front of the model regardless of this zero-chunk result - say so explicitly
            // so a tool-eager model does not read "no indexed content" as "I cannot access this file"
            // and discard content it already has. A file NOT in inlinedAttachmentIds (e.g. a lake doc
            // genuinely still indexing) keeps the honest "not yet processed" wording - it is not
            // inline anywhere, so claiming otherwise would be false. "Full content" is only claimed
            // for fullyInlinedAttachmentIds - a merely-inlined file can be a cosine excerpt or a
            // truncated head (#1163 review), so that claim would be false for it.
            const inlined = new Set(context.inlinedAttachmentIds ?? []);
            const fullyInlined = new Set(context.fullyInlinedAttachmentIds ?? []);
            const inlinedZeroChunkFiles = zeroChunkFiles.filter(f => inlined.has(f.id));
            const fullNames = inlinedZeroChunkFiles.filter(f => fullyInlined.has(f.id)).map(f => `"${f.fileName}"`);
            const partialNames = inlinedZeroChunkFiles.filter(f => !fullyInlined.has(f.id)).map(f => `"${f.fileName}"`);
            if (fullNames.length > 0 || partialNames.length > 0) {
              const parts: string[] = [];
              if (fullNames.length > 0) {
                parts.push(
                  `The document(s) ${fullNames.join(', ')} are attached to this conversation and still ` +
                    `being indexed, so this tool has no stored text for them yet. Their full content was ` +
                    `already provided earlier in this conversation (look for a message starting with ` +
                    `"Here is the content from the attached file" or, with multiple files, "Here are the ` +
                    `contents from"). Answer the user's question from that content.`
                );
              }
              if (partialNames.length > 0) {
                parts.push(
                  `The document(s) ${partialNames.join(', ')} are attached to this conversation and still ` +
                    `being indexed, so this tool has no stored text for them yet. PART of their content was ` +
                    `already provided earlier in this conversation, but what was shown may be an excerpt or ` +
                    `a truncated head - answer from that if it covers the question, but do not assume it is ` +
                    `the whole document.`
                );
              }
              return `${parts.join(' ')} Do NOT tell the user you cannot access the attachment.`;
            }
            return (
              'Found matching documents but no stored text for them yet - indexing may still be in ' +
              'progress. If content for these documents already appears earlier in this conversation, ' +
              'answer from that; only report them as unavailable if nothing about them appears above.'
            );
          }

          // Owner-wide lakes (plus pre-authorized ones) for chip attribution and the audit, shared with
          // dynamicAccess() through ownerAccess(). Deliberately NOT dynamicAccess(): that is the
          // session-narrowed set, and both ask a different question - "what lake was this content",
          // not "what may this session search".
          // A file served by the ownership fast path consults no lake state, so under a narrowed or
          // suppressed session it would attribute to zero lakes - dropping the audit row for access
          // that still happened and mislabelling a lake file's chip as library. Awaited because the
          // chips need it; a failure only drops the origins and the audit row, never the retrieval
          // (an uncaught throw here would reach the outer catch and fail a successful read).
          // undefined on the scoped branch, which has no lake concept, so its chips carry no origin.
          let attributionLakes: ResolvedLakeAccess[] | undefined;
          // The chips' copy: dropped when the lake read degraded, which would otherwise read every
          // lake file as library. The audit keeps attributing against what was seen.
          let originLakes: ResolvedLakeAccess[] | undefined;
          if (!scope) {
            try {
              const owner = await ownerAccess();
              attributionLakes = owner.lakes;
              if (owner.lakeViewComplete !== false) originLakes = owner.lakes;
            } catch (err) {
              context.logger.error('[lakeAccessAudit] failed to resolve retrieve attribution', err);
            }
          }

          // Best-effort audit write, recorded off the critical path (recordLakeAccessEvent is not awaited).
          // Shared by both branches below - only resolvedLakeIds differs.
          const baseAuditPayload = {
            // Always 'user', including an agent-executor run - see ToolContext.userId's doc comment.
            principalKind: 'user' as const,
            principalId: context.userId,
            organizationId: normalizeId(context.user.organizationId),
            fileIds: retrievedFiles.map(f => f.id),
            surface: 'chat-kb-retrieve' as const,
            ...(query ? { queryText: query } : {}),
            questId: context.questId,
            sessionId: context.sessionId,
          };
          if (scope) {
            // Scoped branch has no lake concept at all (resolvedLakeIds is always []) but is
            // recorded regardless, same as the search tool's scoped arm - membership IS the
            // authorization.
            recordLakeAccessEvent(
              context.db.lakeAccessEvents,
              { ...baseAuditPayload, resolvedLakeIds: [] },
              context.logger,
              context.db.adminSettings
            );
          } else if (attributionLakes) {
            // This tool's corpus is always mixed (a direct id can be owned, shared, or lake;
            // Path B's search is owner+shared+org+lake too), so a retrieved file with no
            // recoverable datalake tag may just be the caller's own private file - never fall
            // back to the full scope, and skip the row entirely if nothing retrieved is
            // actually attributable to a lake.
            const resolvedLakeIds = attributeAccessedLakeIds(
              retrievedFiles.map(f => f.tags?.map(t => t.name) ?? []),
              attributionLakes,
              { allowFullScopeFallback: false }
            );
            if (resolvedLakeIds.length > 0) {
              reportFeatureUsed(context, 'data_lake_queried');
              recordLakeAccessEvent(
                context.db.lakeAccessEvents,
                { ...baseAuditPayload, resolvedLakeIds },
                context.logger,
                context.db.adminSettings
              );
            }
          }

          // Create citable source chips for the UI - mirrors web_search pattern.
          // No metadata.chunkId/fullContext here, deliberately: this tool returns WHOLE documents
          // by file id and never scores a chunk, so the whole document IS the cited extent. The
          // chunk anchor belongs only where a passage was ranked (semantic search, forced
          // retrieval); inventing one here would point the reader at an arbitrary paragraph.
          // Ahead of the chips rather than beside the note it also produces: one detector pass
          // feeds both, so the reader is marked with exactly the conflicts the model is warned
          // about (#3041). The statusUpdate that ships these chips fires before the note is even
          // assembled, so computing it down there could never reach them.
          const conflict = buildRetrievalConflictSignal(conflictPassages);

          const unnumberedCitables: CitableSource[] = retrievedFiles.map((file, index) => {
            const conflictsWith = conflict.conflictsByFileId.get(file.id);
            const fileTagNames = file.tags?.map(t => t.name) || [];
            return {
              id: file.id,
              type: 'document' as const,
              title: file.fileName,
              url: `/opti?mode=datalake&article=${file.id}`,
              description: citationTagDescription(fileTagNames),
              timestamp: new Date().toISOString(),
              status: 'complete' as const,
              metadata: {
                sourceSystem: 'knowledge_base',
                tags: fileTagNames,
                relevanceScore: 1 - index * 0.1,
                // Spread and COPIED: an absent key must leave the field off entirely rather than
                // stamping an empty array the chip would badge with no partner to name, and the
                // chip must not alias the detector's own array.
                ...(conflictsWith ? { conflictsWith: [...conflictsWith] } : {}),
                ...(originLakes
                  ? {
                      sourceOrigin: citableOriginFor(
                        { tags: fileTagNames, ownerUserId: normalizeId(file.userId), callerUserId: context.userId },
                        originLakes
                      ),
                    }
                  : {}),
              },
            };
          });

          const numberedCitables = context.numberCitables?.(unnumberedCitables);
          const citables = numberedCitables ?? unnumberedCitables;
          // sections, retrievedFiles and citables are pushed in the same iteration, so index i is
          // one file across all three. The heading is ours at column 0 (forced retrieval's shape).
          const labelledSections = numberedCitables
            ? sections.map((section, i) =>
                section.replace(/^### /, `### [${numberedCitables[i].metadata?.citationIndex}] `)
              )
            : sections;

          // citables mirrors retrievedFiles 1:1 and is therefore always non-empty here (the
          // retrievedFiles.length === 0 case returns above, before this point). retrieval is
          // recorded unconditionally rather than gated on citables.length for that reason.
          await context.statusUpdate(
            {
              promptMeta: {
                citables,
                retrieval: {
                  attempted: true,
                  outcome: 'ok',
                  surfaces: ['knowledgeBaseRetrieve'],
                  dataLakeTags: [],
                },
              },
            },
            'Knowledge base content retrieved'
          );
          context.logger.log(`📖 Knowledge Retrieve: Stored ${citables.length} citables`);

          // This channel returns WHOLE documents (up to ABSOLUTE_MAX_CHARS) and is reachable
          // without a prior search, so the delimiter matters more here than on the search path.
          // The count line is ours and stays outside the block.
          const header = `Retrieved content from ${retrievedFiles.length} of ${files.length} document(s):\n`;
          // Without this a file held back for a rebuild would read as one that does not exist.
          // Only a pending rebuild will finish by itself; a file with no stored text may never have any.
          const heldBackNote = [true, false]
            .map(pending => {
              const names = zeroChunkFiles
                .filter(f => isChunkRebuildPending(f.chunkRebuildRequestedAt) === pending)
                .map(f => `${toContentLabel(f.fileName)} (ID: ${f.id})`)
                .join(', ');
              if (!names) return '';
              const reason = pending ? 'Their search index is being rebuilt' : 'No stored text is available for them';
              return (
                `Matched but not included: ${names}. ${reason}. ` +
                `If their content appears earlier in this conversation, answer from that.\n`
              );
            })
            .join('');
          // Anti-invention rule ahead of the raw document text so it frames how to use it: this tool
          // returns the largest, unclipped block of chunk content, and both patched search surfaces
          // route the model here for "more detail" - the exact moment a leading question tempts it to
          // top off the answer with an unsupported specific. Same shared const as the other surfaces.
          // The rule is our framing and stays outside the delimited content block.
          //
          // The conflict note below is last of our column-0 framing, nearest the content it
          // describes: the documents the caller named disagree, so say so rather than pick a side.
          const result =
            header +
            heldBackNote +
            '\n' +
            `${GROUNDED_NO_INVENTION_RULE}\n\n` +
            (numberedCitables ? `${INDEXED_TOOL_CITATION_RULE}\n\n` : '') +
            conflict.note +
            renderRetrievedContentBlock(labelledSections);

          // Retrieval-scoped lake-prompt injection (#1108): prepend the operating instructions of
          // the trusted lakes this content came from. Skipped for the agent-scoped branch, which
          // must never consult owner-wide access or imply a wider corpus (see kbScope).
          if (scope) return result;
          const datalakeTags = datalakeTagsFrom(retrievedFiles.flatMap(f => f.tags?.map(t => t.name) ?? []));
          return prependRetrievedLakePrompts(context, result, datalakeTags, injectedLakeTags);
        } catch (error) {
          context.logger.error('❌ Knowledge Retrieve: Error during retrieval:', error);
          // Backstop for the shape guard above, so the classification survives a future code path
          // that hands another model-supplied id to Mongoose: a cast failure ON THE MODEL'S OWN
          // file_id is a bad argument, not an outage, and must not spend the one telemetry field
          // operators would page on. Matched by `value` rather than by name alone so a cast of a
          // SERVER-side id (a corrupt row, a chunk read) still reports `failed`. Either way the
          // throw is logged above, so both stay greppable.
          const cast = error as { name?: string; value?: unknown };
          const malformedFileId = file_id !== undefined && cast?.name === 'CastError' && cast.value === file_id;
          // A retrieval that threw must not be byte-identical to one never attempted (#1867).
          await context.statusUpdate({
            promptMeta: {
              retrieval: {
                attempted: true,
                outcome: malformedFileId ? 'ok' : 'failed',
                surfaces: ['knowledgeBaseRetrieve'],
                dataLakeTags: [],
              },
            },
          });
          if (malformedFileId) return notFoundMsg(file_id);
          return 'An error occurred while retrieving document content. Please try again.';
        }
      },
      toolSchema: {
        name: 'retrieve_knowledge_content',
        description:
          'Read the actual text content of knowledge base documents. Use this after search_knowledge_base to read documents by file ID, or provide tags/query to find and read documents in one step. Returns the text content (up to the character budget) to ground your responses.',
        parameters: {
          type: 'object',
          properties: {
            file_id: {
              type: 'string',
              description:
                'The file ID to retrieve: the 24-character hex id shown as "(ID: ...)" in search_knowledge_base results. Not a filename, title, or identifier from document text.',
            },
            tags: {
              type: 'array',
              items: { type: 'string' },
              description:
                'OPTIONAL tag filter (usually unnecessary — search_knowledge_base already returns the content you need). If used, real examples: "acme:vertical:healthcare", "acme:competitor:globex", "acme:type:product-spec".',
            },
            query: {
              type: 'string',
              description: 'Search query to find documents. Can be combined with tags for more targeted retrieval.',
            },
            max_chars: {
              type: 'number',
              description:
                'Maximum characters of content to return (default: 8000, max: 16000). Lower values for quick lookups, higher for detailed reading.',
              minimum: 500,
              maximum: 16000,
            },
            offset: {
              type: 'number',
              description:
                'With file_id only: character position to start from (default 0), per a prior "More follows" line.',
              minimum: 0,
              maximum: MAX_RANGE_OFFSET,
            },
            start_slide: {
              type: 'number',
              description:
                'With file_id only, for slide decks: 1-based slide number to start from. Takes precedence over offset.',
              minimum: 1,
            },
          },
        },
      },
    };
  },
};
