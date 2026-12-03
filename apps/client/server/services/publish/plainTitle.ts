import { parseArtifactsWithFallback } from '@bike4mind/server-utils/app/utils/artifactParser';

// Private-use delimiter for parked code spans; cannot occur in a title that came from chat text.
const CODE_SPAN_MARK = '\uE000';

/**
 * A reply-derived title without its inline markdown markers ("Recap: *Tides*" -> "Recap: Tides").
 * Titles render as plain text (the page <title>, the viewer header, link-preview cards), where the
 * markers would show literally. Not for fabfile titles: a file name's underscores are not emphasis.
 */
export function stripInlineMarkdown(text: string): string {
  // Code span contents are literal, so park them while the emphasis rules run (`a*b*c` keeps its stars).
  const codeSpans: string[] = [];
  const withoutCode = text.replace(/`([^`\n]+)`/g, (_match, code: string) => {
    codeSpans.push(code);
    return `${CODE_SPAN_MARK}${codeSpans.length - 1}${CODE_SPAN_MARK}`;
  });

  return (
    withoutCode
      // The URL may hold one level of balanced parentheses: [a](https://x/(y)).
      .replace(/!?\[([^\]]*)\]\((?:[^()]|\([^()]*\))*\)/g, '$1')
      .replace(/(\*\*|__)(?=\S)(.+?)(?<=\S)\1/g, '$2')
      .replace(/~~(?=\S)(.+?)(?<=\S)~~/g, '$1')
      .replace(/\*(?=\S)(.+?)(?<=\S)\*/g, '$1')
      .replace(/(^|\W)_(?=\S)(.+?)(?<=\S)_(?!\w)/g, '$1$2')
      .replace(new RegExp(`${CODE_SPAN_MARK}(\\d+)${CODE_SPAN_MARK}`, 'g'), (_match, index: string) => {
        return codeSpans[Number(index)] ?? '';
      })
      .trim()
  );
}

export const REPLY_TITLE_MAX = 120;

/** Cut `text` to at most `max` chars at a word boundary, appending an ellipsis when shortened. */
export function truncateAtWord(text: string, max: number): string {
  if (text.length <= max) return text;
  const room = max - 3;
  const cut = text.slice(0, room + 1);
  const lastSpace = cut.search(/\s\S*$/);
  const base = lastSpace > room / 2 ? cut.slice(0, lastSpace) : text.slice(0, room);
  return `${base.replace(/[\s.,;:!?-]+$/, '')}...`;
}

const REPLY_FALLBACK_TITLE = 'Shared reply';

/** A prose line's title form: heading, quote and list markers plus inline markdown removed, capped. */
function titleFromLine(line: string): string {
  return truncateAtWord(
    stripInlineMarkdown(line.slice(0, REPLY_TITLE_MAX * 4).replace(/^#+\s*/, '')).replace(/^[*_>-]+\s*/, ''),
    REPLY_TITLE_MAX
  );
}

const FENCE_OPEN = /^(`{3,}|~{3,})/;
// A GFM delimiter row ("|---|:--:|"); the caller also requires a pipe so a bare "---" rule is not one.
const TABLE_DELIMITER = /^\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?$/;
const isTableDelimiter = (line: string | undefined): boolean =>
  !!line && line.includes('|') && TABLE_DELIMITER.test(line);

function tableHeaderTitle(row: string): string {
  const cells = row
    .split('|')
    .map(cell => stripInlineMarkdown(cell.trim()))
    .filter(Boolean);
  return truncateAtWord(cells.join(', '), REPLY_TITLE_MAX);
}

/**
 * Title candidates from a reply's trimmed lines. `prose` is the first line outside code fences and
 * tables; `content` is the first table's header cells or the first code line, for a reply that has
 * no prose. Table rows and fences would otherwise show as raw syntax ("| a | b |", "```bash").
 */
function scanReplyLines(lines: string[]): { prose?: string; content?: string } {
  let fence: string | undefined;
  let inTable = false;
  let content: string | undefined;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (fence) {
      if (line.length >= fence.length && [...line].every(c => c === fence?.[0])) fence = undefined;
      else if (line && !content) content = truncateAtWord(line, REPLY_TITLE_MAX);
      continue;
    }
    const open = FENCE_OPEN.exec(line);
    if (open) {
      fence = open[1];
      inTable = false;
      continue;
    }
    if (!line) {
      inTable = false;
      continue;
    }
    const tableRow =
      line.startsWith('|') ||
      isTableDelimiter(line) ||
      (line.includes('|') && (inTable || isTableDelimiter(lines[i + 1])));
    if (tableRow) {
      if (!inTable && !content && !isTableDelimiter(line)) content = tableHeaderTitle(line) || undefined;
      inTable = true;
      continue;
    }
    inTable = false;
    const prose = titleFromLine(line);
    if (prose) return { prose, content };
  }
  return { content };
}

/**
 * What a reply's title is judged against, from one parse of its body: the raw first line (after
 * embedded `<artifact>` blocks are removed), whether that line is a code fence or table row, and the
 * title deriveReplyTitle gives it today.
 */
export interface ReplyTitleBasis {
  firstLine?: string;
  firstLineIsSyntax: boolean;
  derived: string;
}

export function replyTitleBasis(markdown: string): ReplyTitleBasis {
  const { cleanedContent, artifacts } = parseArtifactsWithFallback(markdown);
  const lines = cleanedContent.split('\n').map(l => l.trim());
  const { prose, content } = scanReplyLines(lines);
  const named = artifacts.find(a => a.title && a.title !== 'Untitled Artifact');
  const firstIndex = lines.findIndex(Boolean);
  const firstLine = firstIndex === -1 ? undefined : lines[firstIndex];
  return {
    firstLine,
    firstLineIsSyntax:
      !!firstLine &&
      (FENCE_OPEN.test(firstLine) ||
        firstLine.startsWith('|') ||
        (firstLine.includes('|') && isTableDelimiter(lines[firstIndex + 1]))),
    derived: prose || (named?.title && truncateAtWord(named.title, REPLY_TITLE_MAX)) || content || REPLY_FALLBACK_TITLE,
  };
}

/**
 * A plain-text title for a reply: its first prose line, else an embedded artifact's name, else the
 * first table's header cells or first code line, else REPLY_FALLBACK_TITLE. Embedded `<artifact>`
 * blocks are removed first so their wrapper tag never becomes the title (#708).
 */
export function deriveReplyTitle(markdown: string): string {
  return replyTitleBasis(markdown).derived;
}

/**
 * The display form of a stored reply title. A title an earlier deriveReplyTitle cut from the first
 * line is re-derived: one cut before markers were stripped renders without them, and one cut from a
 * table row or code fence takes today's title. A caller-supplied title (POST /api/publish/reply
 * `title`, an owner rename via PATCH /api/publish/artifacts/[id]) or an embedded artifact's name is
 * shown verbatim, unless it happens to equal such a cut.
 */
export function displayReplyTitle(storedTitle: string, markdown: string): string {
  return displayReplyTitleFromBasis(storedTitle, replyTitleBasis(markdown));
}

/** displayReplyTitle for a caller that already holds `replyTitleBasis(markdown)`, so the body is parsed once. */
export function displayReplyTitleFromBasis(
  storedTitle: string,
  { firstLine, firstLineIsSyntax, derived }: ReplyTitleBasis
): string {
  if (!firstLine) return storedTitle;
  const legacyDerived = truncateAtWord(
    firstLine
      .slice(0, REPLY_TITLE_MAX * 4)
      .replace(/^#+\s*/, '')
      .replace(/^[*_>-]+\s*/, ''),
    REPLY_TITLE_MAX
  );
  if (firstLineIsSyntax && (storedTitle === legacyDerived || storedTitle === titleFromLine(firstLine))) return derived;
  return storedTitle === legacyDerived ? stripInlineMarkdown(storedTitle) : storedTitle;
}
