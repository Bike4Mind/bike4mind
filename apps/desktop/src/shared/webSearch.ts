/**
 * The web tools' names and the one parser both sides read a search result with: main to count
 * hits for the model's header, the renderer to list them under the row.
 *
 * The text is what /api/tools/web-search returns (performWebSearch in
 * b4m-core/services/src/llm/tools/implementation/websearch): one block per hit, separated by a
 * blank line, that opens with `N. **title**` and closes with `Source: [host](url)`. Must stay in
 * sync with that format.
 */

export const WEB_SEARCH_TOOL_NAME = 'web_search';
export const WEB_FETCH_TOOL_NAME = 'web_fetch';

export interface WebSearchHit {
  title: string;
  url: string;
  host: string;
  /** The turn-wide number a labelled result carries (`[3] **title**`); absent on an unlabelled one. */
  n?: number;
}

/** web_search returns at most 10; anything past this is not a list the row should draw. */
const MAX_HITS = 20;

const TITLE_LINE = /^(?:\d+\.|\[(\d+)\]) \*\*(.*)\*\*$/;
const SOURCE_LINE = /^Source: \[[^\]\n]*\]\((\S+)\)$/;

const FRAME_OPEN = /^<<<web-content ([0-9a-f]+)>>>$/m;

/** The body inside frameWebContent's fence (main/chat/tools/webTools.ts); text with no fence is returned as is. */
export function unframeWebContent(text: string): string {
  const open = FRAME_OPEN.exec(text);
  if (!open) return text;
  const rest = text.slice(open.index + open[0].length + 1);
  // Matched on this fence's nonce: a third-party snippet can carry a close marker of its own.
  const close = rest.lastIndexOf(`<<<end web-content ${open[1]}>>>`);
  return close === -1 ? rest : rest.slice(0, close);
}

export function isWebUrl(value: string): boolean {
  try {
    const { protocol } = new URL(value);
    return protocol === 'http:' || protocol === 'https:';
  } catch {
    return false;
  }
}

export function hostOf(value: string): string {
  try {
    return new URL(value).hostname.replace(/^www\./, '');
  } catch {
    return '';
  }
}

/**
 * The hits in a search result, in order.
 *
 * Read per block, first line and last line only: the server strips newlines from titles and
 * snippets, so a hostile snippet cannot start a block of its own, and a snippet written to look
 * like a `Source:` line is never the block's last line.
 */
export function parseWebSearchResults(text: string): WebSearchHit[] {
  const hits: WebSearchHit[] = [];
  for (const block of unframeWebContent(text).split(/\n{2,}/)) {
    const lines = block.trim().split('\n');
    if (lines.length < 2) continue;
    const titleMatch = TITLE_LINE.exec(lines[0]);
    const title = titleMatch?.[2]?.trim();
    const url = SOURCE_LINE.exec(lines[lines.length - 1])?.[1];
    if (!title || !url || !isWebUrl(url)) continue;
    const n = titleMatch?.[1] ? Number(titleMatch[1]) : undefined;
    hits.push({ title, url, host: hostOf(url), ...(n ? { n } : {}) });
    if (hits.length === MAX_HITS) break;
  }
  return hits;
}

/** One source a turn's web tools returned, under the number the model was told to cite it by. */
export interface TurnSource {
  n: number;
  title: string;
  url: string;
  host: string;
}

/** Hands out a turn's source numbers: 1..N in the order URLs first appear, a repeat keeping its first. */
export class TurnSourceCounter {
  private readonly numbers = new Map<string, number>();
  private next = 1;

  /** `seed` is the sources a resumed reply already holds; they keep their numbers. */
  constructor(seed: readonly TurnSource[] = []) {
    for (const source of seed) {
      if (!this.numbers.has(source.url)) this.numbers.set(source.url, source.n);
      // Highest old number + 1, not size + 1: numbers cut off by capBody leave gaps.
      this.next = Math.max(this.next, source.n + 1);
    }
  }

  assign(url: string): number {
    let n = this.numbers.get(url);
    if (n === undefined) {
      n = this.next++;
      this.numbers.set(url, n);
    }
    return n;
  }
}

/** `text` with each hit's `N.` replaced by its turn-wide `[N]`, which parseWebSearchResults still reads. */
export function labelSearchResults(text: string, counter: TurnSourceCounter): string {
  let labelled = 0;
  return text
    .split(/(\n{2,})/)
    .map(block => {
      if (labelled === MAX_HITS) return block;
      const body = block.trimEnd();
      const lines = body.split('\n');
      if (lines.length < 2) return block;
      const title = TITLE_LINE.exec(lines[0])?.[2]?.trim();
      const url = SOURCE_LINE.exec(lines[lines.length - 1])?.[1];
      if (!title || !url || !isWebUrl(url)) return block;
      labelled += 1;
      lines[0] = `[${counter.assign(url)}] **${title}**`;
      return lines.join('\n') + block.slice(body.length);
    })
    .join('');
}

/** The first line web_fetch frames its page with once numbered: `Source [N]: <url>`. */
const FETCH_LABEL = /^Source \[(\d+)\]: (\S+)/;

interface SourceCall {
  name: string;
  status: string;
  preview?: string;
}

/**
 * The sources a turn's finished web calls returned, in number order, read from the labels main
 * wrote into their results. Calls from before numbering carry none, so nothing resolves.
 */
export function numberTurnSources(calls: readonly SourceCall[]): TurnSource[] {
  const found = new Map<number, TurnSource>();
  for (const call of calls) {
    if (call.status !== 'done' || !call.preview) continue;
    if (call.name === WEB_SEARCH_TOOL_NAME) {
      for (const hit of parseWebSearchResults(call.preview)) {
        if (hit.n && !found.has(hit.n)) found.set(hit.n, { n: hit.n, title: hit.title, url: hit.url, host: hit.host });
      }
    } else if (call.name === WEB_FETCH_TOOL_NAME) {
      const match = FETCH_LABEL.exec(call.preview);
      const n = match ? Number(match[1]) : 0;
      const url = match?.[2] ?? '';
      if (n && isWebUrl(url) && !found.has(n)) found.set(n, { n, title: hostOf(url), url, host: hostOf(url) });
    }
  }
  return [...found.values()].sort((a, b) => a.n - b.n);
}
