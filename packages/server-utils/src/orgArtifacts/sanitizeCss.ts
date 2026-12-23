import * as csstree from 'css-tree';

export type SanitizedCss = {
  css: string;
  /** How many references to something outside the document were taken out. */
  outsideReferences: number;
};

type Token = { type: number; text: string };

const {
  AtKeyword, BadUrl, Comment, Function: FunctionToken, LeftCurlyBracket, LeftParenthesis, LeftSquareBracket,
  RightCurlyBracket, RightParenthesis, RightSquareBracket, Semicolon, String: StringToken, Url,
} = csstree.tokenTypes; // prettier-ignore

/** The token that closes each token that opens something. */
const CLOSERS = new Map<number, number>([
  [FunctionToken, RightParenthesis],
  [LeftParenthesis, RightParenthesis],
  [LeftSquareBracket, RightSquareBracket],
  [LeftCurlyBracket, RightCurlyBracket],
]);

/** Points at nothing, and stays valid wherever a url() is allowed. */
const EMPTY_ADDRESS = 'data:,';
const EMPTY_URL = `url(${EMPTY_ADDRESS})`;

const KEPT_ADDRESS = /^(?:data:(?:image|font|application)\/|data:,$|#)/i;

/** Functions that take an address as a string. */
const ADDRESS_FUNCTION = /^(?:url|src|image|(?:-webkit-)?image-set|(?:-webkit-)?cross-fade)$/;

/** Functions whose result is only known in the browser, so an address could arrive through them. */
const LATE_VALUE_FUNCTION = /^(?:var|attr|env|if|inherit|--.*)$/;

/** No real stylesheet comes near this, and a browser may handle deeper ones badly. */
const MAX_NESTING = 64;

const REMOVED_AT_RULES = new Set(['import', 'namespace', 'charset', 'document', '-moz-document']);

const NOTHING_KEPT: SanitizedCss = { css: '', outsideReferences: 1 };

/**
 * Keep the styling and drop every reference to something outside the document: imports, remote images and
 * remote fonts.
 *
 * Works on tokens and leaves the rest of the text as written. css-tree's parser is not used: on some short
 * inputs it never returns. The tokenizer is one linear pass, and an address can only be a url() token or a
 * string inside one of a few functions, whatever rule or invalid text surrounds it.
 */
export function sanitizeCss(source: string): SanitizedCss {
  const tokens = tokenize(source);
  if (tokens.some(isDisguisedUrl) || nestingOf(tokens) > MAX_NESTING) return NOTHING_KEPT;

  let css = '';
  let outsideReferences = 0;
  for (let index = 0; index < tokens.length; index += 1) {
    const { type, text } = tokens[index];
    if (type === Comment) {
      // Not simply removed: a comment also keeps its neighbours from joining into one word.
      css += '/**/';
    } else if (type === BadUrl || (type === Url && !KEPT_ADDRESS.test(csstree.url.decode(text).trim()))) {
      css += EMPTY_URL;
      outsideReferences += 1;
    } else if (type === AtKeyword && REMOVED_AT_RULES.has(nameOf(text.slice(1)))) {
      if (nameOf(text.slice(1)) === 'import') outsideReferences += 1;
      index = endOfAtRule(tokens, index);
    } else if (type === FunctionToken && ADDRESS_FUNCTION.test(functionName(text))) {
      const end = endOfBlock(tokens, index);
      if (mayNameOutsideAddress(tokens.slice(index + 1, end))) {
        css += EMPTY_URL;
        outsideReferences += 1;
        index = end;
      } else {
        css += text;
      }
    } else {
      css += text;
    }
  }

  // Inside a string "<\/" still reads as "</", and the text can no longer close its style element.
  return { css: css.replace(/<\//g, '<\\/'), outsideReferences };
}

function tokenize(source: string): Token[] {
  const text = source.replace(/^\uFEFF+/, '');
  const tokens: Token[] = [];
  csstree.tokenize(text, (type, start, end) => tokens.push({ type, text: text.slice(start, end) }));
  return tokens;
}

/** The name without escapes, in lower case. */
const nameOf = (text: string): string => csstree.ident.decode(text).toLowerCase();

/** Browsers disagree on which characters beyond ASCII may be part of a name, so only what follows them counts. */
const functionName = (text: string): string => nameOf(text.slice(0, -1)).replace(/^.*[^\0-\x7f]/s, '');

/**
 * url( spelled with an escape, or behind a character some browsers do not read as part of the name. A browser
 * may read what follows as one address where the tokenizer sees separate tokens, so nothing after it can be
 * trusted.
 */
const isDisguisedUrl = ({ type, text }: Token): boolean =>
  type === FunctionToken && functionName(text) === 'url' && text.toLowerCase() !== 'url(';

/** Address functions nest inside each other, so each string is judged by its own innermost function. */
function mayNameOutsideAddress(tokens: Token[]): boolean {
  return tokens.some(({ type, text }, index) => {
    if (type === FunctionToken) return LATE_VALUE_FUNCTION.test(functionName(text));
    if (type !== StringToken || KEPT_ADDRESS.test(csstree.string.decode(text).trim())) return false;
    // image-set("..." type("image/png")): a file type, not an address.
    const before = tokens[index - 1];
    return !(before?.type === FunctionToken && functionName(before.text) === 'type');
  });
}

/** Index of the token that closes the block opened at `start`, or of the last token when nothing does. */
function endOfBlock(tokens: Token[], start: number): number {
  const open: (number | undefined)[] = [];
  for (let index = start; index < tokens.length; index += 1) {
    const { type } = tokens[index];
    if (CLOSERS.has(type)) open.push(CLOSERS.get(type));
    else if (type === open.at(-1)) open.pop();
    if (open.length === 0) return index;
  }
  return tokens.length - 1;
}

/** Index of the last token of the at-rule at `start`: its semicolon, its block, or the end of what holds it. */
function endOfAtRule(tokens: Token[], start: number): number {
  for (let index = start + 1; index < tokens.length; index += 1) {
    const { type } = tokens[index];
    if (type === Semicolon) return index;
    if (type === RightCurlyBracket) return index - 1;
    if (!CLOSERS.has(type)) continue;
    index = endOfBlock(tokens, index);
    if (type === LeftCurlyBracket) return index;
  }
  return tokens.length - 1;
}

function nestingOf(tokens: Token[]): number {
  let depth = 0;
  let deepest = 0;
  for (const { type } of tokens) {
    if (CLOSERS.has(type)) deepest = Math.max(deepest, (depth += 1));
    else if (type === RightParenthesis || type === RightSquareBracket || type === RightCurlyBracket)
      depth = Math.max(0, depth - 1);
  }
  return deepest;
}
