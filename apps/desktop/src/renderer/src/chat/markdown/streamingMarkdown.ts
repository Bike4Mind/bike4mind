/** Up to three spaces of indent, then the fence itself, then whatever the line carries after it. */
const FENCE_LINE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const BLOCKQUOTE_PREFIX = /^(?: {0,3}> ?)*/;

/** The fence open after a fence line, given the one open before it (null for none). */
function nextFence(open: string | null, match: RegExpExecArray): string | null {
  const [, marker = '', rest = ''] = match;
  // An info string may not contain a backtick, which is what stops "```a`b" opening a block.
  if (open === null) return marker.startsWith('`') && rest.includes('`') ? null : marker;
  // A closing fence is the same character, at least as long, and carries nothing else.
  return marker[0] === open[0] && marker.length >= open.length && rest.trim() === '' ? null : open;
}

/**
 * The same text with an unterminated code fence closed off.
 *
 * Every delta hands the renderer a half-written message, so while a code block streams its
 * fence is open by definition. remark already runs an unclosed fence to the end of the input,
 * which draws the right thing on its own - with one exception that this exists for: when the
 * opening fence is the last line and nothing has arrived under it yet, the code node starts
 * and ends on that single line, and the position test ReplyMarkdown uses to tell inline code
 * from a block reads any single-line node as inline. The block would render as an inline chip
 * for one token and then jump into a block once the next newline landed. Closing the fence
 * keeps the node two lines tall from the moment it opens, so it is a block the whole way.
 *
 * Nothing else about a half-written message is repaired here. A table whose delimiter row has
 * not arrived is a paragraph, and a "**" with no partner is those two characters, because that
 * is what the text says so far; both settle as the rest lands. Guessing at the author's
 * intention would mean drawing something the model has not said yet.
 */
export function closeOpenFence(text: string): string {
  let open: string | null = null;

  for (const line of text.split('\n')) {
    const match = FENCE_LINE.exec(line);
    if (match) open = nextFence(open, match);
  }

  if (open === null) return text;
  return text.endsWith('\n') ? `${text}${open}` : `${text}\n${open}`;
}

/**
 * The text split at a `$$` display block that has opened but not closed yet, so the caller can
 * draw that tail as plain source instead of letting KaTeX parse half an equation. Fenced code is
 * skipped so a `$$` inside a block does not count; blockquote markers are looked through, since
 * remark-math opens a block at `> $$` too. A fence or `$$` block only closes at the quote depth it
 * opened at, and ends with its blockquote, since neither takes lazy continuation lines.
 */
export function splitOpenMath(text: string): { head: string; tail: string } {
  let fence: string | null = null;
  let fenceDepth = 0;
  let openAt = -1;
  let mathDepth = 0;
  let offset = 0;
  for (const line of text.split('\n')) {
    const prefix = BLOCKQUOTE_PREFIX.exec(line)?.[0] ?? '';
    const depth = prefix.split('>').length - 1;
    const body = line.slice(prefix.length);
    if (fence !== null && depth < fenceDepth) fence = null;
    if (openAt >= 0 && depth < mathDepth) openAt = -1;

    if (fence !== null) {
      const match = depth === fenceDepth ? FENCE_LINE.exec(body) : null;
      if (match) fence = nextFence(fence, match);
    } else if (openAt >= 0) {
      if (depth === mathDepth && body.trim() === '$$') openAt = -1;
    } else {
      const match = FENCE_LINE.exec(body);
      if (match) {
        fence = nextFence(null, match);
        fenceDepth = depth;
      } else if (body.trim() === '$$') {
        openAt = offset;
        mathDepth = depth;
      }
    }
    offset += line.length + 1;
  }
  return openAt < 0 ? { head: text, tail: '' } : { head: text.slice(0, openAt), tail: text.slice(openAt) };
}
