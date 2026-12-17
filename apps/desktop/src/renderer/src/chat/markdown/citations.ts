import { findCitationMarkers } from '@bike4mind/common';

interface HastNode {
  type: string;
  tagName?: string;
  value?: string;
  properties?: Record<string, unknown>;
  children?: HastNode[];
}

/** The attribute ReplyMarkdown's `span` component reads: the marker's numbers, comma-joined. */
export const CITATION_PROPERTY = 'dataCitation';

/** Markers that render as chips: not a link label `[1](url)` or a reference definition `[1]: url`. */
export function findChipMarkers(value: string): ReturnType<typeof findCitationMarkers> {
  return findCitationMarkers(value).filter(marker => {
    const next = value[marker.start + marker.text.length];
    return next !== '(' && next !== ':';
  });
}

function splitMarkers(value: string): HastNode[] | null {
  const markers = findChipMarkers(value);
  if (markers.length === 0) return null;
  const parts: HastNode[] = [];
  let last = 0;
  for (const marker of markers) {
    if (marker.start > last) {
      // A non-breaking space keeps the chip on the line of the word before it; a soft line
      // break before the marker is whitespace too, so it is swapped the same way.
      parts.push({ type: 'text', value: value.slice(last, marker.start).replace(/[ \t\r\n]+$/, '\u00a0') });
    }
    parts.push({
      type: 'element',
      tagName: 'span',
      properties: { [CITATION_PROPERTY]: marker.numbers.map(n => n.value).join(',') },
      children: [{ type: 'text', value: marker.text }],
    });
    last = marker.start + marker.text.length;
  }
  if (last < value.length) parts.push({ type: 'text', value: value.slice(last) });
  return parts;
}

function walk(node: HastNode): void {
  if (!node.children) return;
  const next: HastNode[] = [];
  for (const child of node.children) {
    if (child.type === 'text' && child.value) {
      next.push(...(splitMarkers(child.value) ?? [child]));
      continue;
    }
    if (child.type === 'element' && child.tagName !== 'a' && child.tagName !== 'pre' && child.tagName !== 'code') {
      walk(child);
    }
    next.push(child);
  }
  node.children = next;
}

/**
 * Wraps each `[N]` marker in prose in a span carrying its numbers. Runs AFTER rehype-sanitize,
 * which would strip the attribute; whether a number names a source is decided at render time.
 */
export function rehypeCitations() {
  return (tree: HastNode) => walk(tree);
}
