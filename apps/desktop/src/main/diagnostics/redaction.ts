import { FEEDBACK_DIAGNOSTICS_LIMITS, toRouteTemplate } from '@bike4mind/common';
import { redact } from '@shared/redact';

/** Text past this is dropped before any pattern runs, so none of them can be made slow. */
export const MAX_REDACTION_INPUT = 2000;

const REDACTED = '[redacted]';

// Finished pieces (a reduced path, a templated URL) are swapped for these private-use marks, so a
// later rule cannot rewrite them.
const MARK_OPEN = '\uE000';
const MARK_CLOSE = '\uE001';
const MARK = new RegExp(`${MARK_OPEN}(\\d+)${MARK_CLOSE}`, 'g');
const MARK_CHARS = new RegExp(`[${MARK_OPEN}${MARK_CLOSE}]`, 'g');

/** Node puts the whole command line, arguments included, on the first line and stderr below it. */
const COMMAND_FAILED = /(Command failed)\b[\s\S]*?(?:\r?\n(?=\s*(?:fatal|error|warning|npm err!|npm error)\b)|$)/gi;

const URL_TEXT = /\b[a-z][a-z0-9+.-]{1,30}:\/\/[^\s"'<>`]+/gi;
const API_PATH = /(?<![\w/.])\/api\/[^\s"'<>`]*/g;
const TRAILING_PUNCTUATION = /[.,;:!)\]}]+$/;

const SECRET_HEADER = /\b((?:proxy-)?authorization|(?:set-)?cookie|x-api-key)("?\s*[:=]\s*)[^\r\n]+/gi;
const NAMED_CREDENTIAL = /\b([\w-]{0,60}(?:key|token|secret|password))("?\s*:\s*"?)[^\s",}]+/gi;
const DATA_URI = /\bdata:[^\s"'<>`]+/gi;
const BEARER = /\b(bearer)\s+(?=\S*\d)\S{4,}/gi;
const KEY_SHAPED =
  /\b(?:(?:sk|pk|rk|hf|gh[opsur]|github_pat|glpat|xox[a-z]|b4m_[a-z]+)[-_][\w-]{6,}|AKIA[0-9A-Z]{12,}|AIza[\w-]{20,})/gi;
const PAIR = /\b([A-Za-z_][\w.-]{0,60})=("[^"]*"|'[^']*'|[^\s=>]\S*)/g;

const LONG_PATH_PREFIX = /\\\\[?.]\\(?:UNC\\)?/g;
// Closed by a quote no letter follows, so a name such as "Jo's plan" does not end the path early.
const QUOTED_PATH = /(["'`])((?:[A-Za-z]:)?[\\/](?:(?!\1(?!\w))[^\r\n])*)\1(?!\w)/g;
const DOUBLE_QUOTED = /"[^"]*(?:"|$)|\u201C[^\u201D]*(?:\u201D|$)/g;
const QUOTED_MARK = new RegExp(`^"${MARK_OPEN}\\d+${MARK_CLOSE}"$`);

const SEGMENT = '(?:[^\\s"\'`<>|*?:/\\\\])';
// A folder name may hold a few spaces, but only when a separator follows it.
const folders = (separator: string, segment: string) => `(?:${segment}+(?: ${segment}+){0,3}${separator}+)*`;
const POSIX_SEGMENT = '(?:[^\\s"\'`<>|*?:/\\\\]|\\\\.)';
const POSIX_PATH = new RegExp(
  `(?<![\\w~./${MARK_CLOSE}])/(?=${POSIX_SEGMENT}+[ /])${folders('/', POSIX_SEGMENT)}${POSIX_SEGMENT}*`,
  'g'
);
const DRIVE_PATH = new RegExp(`(?<![A-Za-z0-9])[A-Za-z]:[\\\\/]+${folders('[\\\\/]', SEGMENT)}${SEGMENT}*`, 'g');
const UNC_PATH = new RegExp(
  `(?<![\\w~:\\\\/])[\\\\/]{2,4}${SEGMENT}+[\\\\/]+${folders('[\\\\/]', SEGMENT)}${SEGMENT}*`,
  'g'
);

const LONG_SEGMENT = /^[\w+=.-]{40,}$/;

/** `toRouteTemplate`, also hiding segments that can hold a name, an address or a digitless token. */
export function requestRoute(url: string): string {
  return toRouteTemplate(url)
    .split('/')
    .map(segment => (/[%@]/.test(segment) || LONG_SEGMENT.test(segment) ? ':redacted' : segment))
    .join('/');
}

function segmentsOf(path: string): string[] {
  return path.split(/[\\/]+/).filter(Boolean);
}

function rootPattern(root: string): string | null {
  const segments = segmentsOf(root).map(segment => segment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  if (segments.length === 0) return null;
  const lead = /^[\\/]/.test(root) ? '[\\\\/]+' : '';
  // Not followed by more of the same name, so /Users/jo does not match /Users/joan or /Users/jo.bak.
  return `${lead}${segments.join('[\\\\/]+')}(?![\\w+@%$#~-]|\\.\\w)`;
}

export type DiagnosticsRedactor = (text: string, options?: { opaque?: boolean }) => string;

/**
 * Makes any text fit for a feedback report: one line of at most 200 characters with the home folder
 * as `~`, other paths cut to their last part, URLs cut to a route, and credentials, `KEY=value`
 * values, command lines and double-quoted text (a chat title, a snippet of content) removed.
 * `opaque: false` keeps long unbroken runs, for text known to be an identifier such as a model id.
 */
export function createDiagnosticsRedactor({
  home,
  appRoots,
}: {
  home: string;
  appRoots: readonly string[];
}): DiagnosticsRedactor {
  const homePattern = rootPattern(home);
  const rest = `((?:[\\\\/]+${SEGMENT}*)*)`;
  const homePath = homePattern && new RegExp(`(?<![\\w~.])${homePattern}${rest}`, 'gi');
  const homeAnywhere = homePattern && new RegExp(homePattern, 'gi');
  const quotedHome = homePattern && new RegExp(`^${homePattern}`, 'i');
  const appPatterns = appRoots.map(rootPattern).filter(pattern => pattern !== null);
  const appPath = appPatterns.length > 0 && new RegExp(`(?<![\\w~.])(?:${appPatterns.join('|')})${rest}`, 'gi');
  const quotedApp = appPatterns.length > 0 && new RegExp(`^(?:${appPatterns.join('|')})`, 'i');

  const underHome = (path: string) =>
    `~${path.replace(/[^\\/]+/g, part => (LONG_SEGMENT.test(part) ? REDACTED : part))}`;
  const reducePath = (path: string): string => {
    const inHome = quotedHome && quotedHome.exec(path);
    if (inHome) return underHome(path.slice(inHome[0].length));
    if (quotedApp && quotedApp.test(path)) return path;
    const segments = segmentsOf(path);
    return (segments.length > 1 && segments.at(-1)) || path;
  };
  const reduceUrl = (text: string): string => {
    try {
      const url = new URL(text);
      if (url.protocol === 'file:') {
        const path = decodeURIComponent(url.pathname);
        return reducePath(/^\/[A-Za-z]:/.test(path) ? path.slice(1) : path);
      }
      const route = requestRoute(url.pathname);
      return `${url.protocol}//${url.host}${route === '/' && !text.endsWith('/') ? '' : route}`;
    } catch {
      return REDACTED;
    }
  };

  return (input, { opaque = true } = {}) => {
    let text = input;
    if (text.length >= MAX_REDACTION_INPUT) {
      text = text.slice(0, MAX_REDACTION_INPUT);
      // The last run may be half a token, too short for its pattern to match.
      text = `${text.slice(0, text.search(/\s\S*$/) + 1)}${REDACTED}`;
    }
    const finished: string[] = [];
    const finish = (value: string) => `${MARK_OPEN}${finished.push(value) - 1}${MARK_CLOSE}`;
    /** Reduces a match while leaving the sentence punctuation it ran into outside. */
    const finishTrimmed = (reduce: (value: string) => string) => (match: string) => {
      const tail = TRAILING_PUNCTUATION.exec(match)?.[0] ?? '';
      const body = match.slice(0, match.length - tail.length);
      return body ? finish(reduce(body)) + tail : match;
    };

    text = text
      .replace(MARK_CHARS, '')
      .replace(COMMAND_FAILED, '$1 ')
      .replace(LONG_PATH_PREFIX, '')
      .replace(URL_TEXT, finishTrimmed(reduceUrl))
      .replace(API_PATH, finishTrimmed(requestRoute))
      .replace(DATA_URI, `data:${REDACTED}`)
      .replace(SECRET_HEADER, `$1$2${REDACTED}`)
      .replace(NAMED_CREDENTIAL, `$1$2${REDACTED}`)
      .replace(BEARER, `$1 ${REDACTED}`)
      .replace(KEY_SHAPED, REDACTED);
    text = redact(text, { opaque: false })
      .replace(PAIR, `$1=${REDACTED}`)
      .replace(QUOTED_PATH, (match, quote: string, path: string) =>
        segmentsOf(path).length > 1 ? `${quote}${finish(reducePath(path))}${quote}` : match
      );
    if (homePath) text = text.replace(homePath, (_match, tail: string) => finish(underHome(tail)));
    if (appPath) text = text.replace(appPath, match => finish(match));
    text = text
      .replace(DRIVE_PATH, finishTrimmed(reducePath))
      .replace(UNC_PATH, finishTrimmed(reducePath))
      .replace(POSIX_PATH, finishTrimmed(reducePath))
      .replace(DOUBLE_QUOTED, match => (QUOTED_MARK.test(match) ? match : `"${REDACTED}"`));
    if (homeAnywhere) text = text.replace(homeAnywhere, '~');
    if (opaque) text = redact(text);
    return text
      .replace(MARK, (_match, index: string) => finished[Number(index)] ?? '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, FEEDBACK_DIAGNOSTICS_LIMITS.message);
  };
}
