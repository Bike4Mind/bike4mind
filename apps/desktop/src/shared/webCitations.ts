import { findCitationMarkers } from '@bike4mind/common';

/** Fenced and inline code: a `[3]` in code is code, not a citation. */
export const CODE_SPAN = /```[\s\S]*?(?:```|$)|`[^`\n]*`/g;

/**
 * Removes every `[N]` citation marker outside code, with the space before it. Desktop has no
 * citation chip yet, so a marker is never resolved to a source; stripping keeps a literal `[3]`
 * from reading as broken output. A bracketed number that is a link's text (`[3](url)`) stays.
 */
export function stripCitationMarkers(text: string): string {
  let result = '';
  let last = 0;
  for (const code of text.matchAll(CODE_SPAN)) {
    result += stripInProse(text.slice(last, code.index));
    result += code[0];
    last = code.index + code[0].length;
  }
  return result + stripInProse(text.slice(last));
}

function stripInProse(prose: string): string {
  let result = '';
  let last = 0;
  for (const marker of findCitationMarkers(prose)) {
    const end = marker.start + marker.text.length;
    if (prose[end] === '(' || prose[end] === ':') continue;
    let start = marker.start;
    while (start > last && (prose[start - 1] === ' ' || prose[start - 1] === '\t')) start--;
    result += prose.slice(last, start);
    last = end;
  }
  return result + prose.slice(last);
}
