import { escapeRegex } from '@bike4mind/utils/escapeRegex';

const MAX_SEARCH_LENGTH = 100;

/**
 * The case-insensitive literal pattern a search term marks, with one capture group so
 * `String.split` keeps the matches at the odd indices. Null when there is nothing to mark. The term is
 * escaped, so any character is matched literally; it is cut by code point so an emoji is never split.
 */
export const searchPattern = (search?: string): RegExp | null => {
  if (!search) return null;
  return new RegExp(`(${escapeRegex(Array.from(search).slice(0, MAX_SEARCH_LENGTH).join(''))})`, 'gi');
};

/**
 * The shape shared by a hast tree (react-markdown) and react-syntax-highlighter's rows, so one walk
 * marks both.
 */
export interface MarkableNode {
  type: string;
  value?: string;
  tagName?: string;
  properties?: Record<string, unknown>;
  children?: MarkableNode[];
}

// Subtrees whose text is not plain visible prose: a fenced block's text is read back as a string
// by the code renderers, and KaTeX output is a layout of spans plus a MathML copy for screen readers.
const SKIPPED_TAGS = new Set(['pre', 'script', 'style', 'svg', 'math', 'mark']);

const isSkipped = (node: MarkableNode): boolean => {
  if (node.tagName && SKIPPED_TAGS.has(node.tagName)) return true;
  const className = node.properties?.className;
  return Array.isArray(className) && className.some(name => typeof name === 'string' && name.startsWith('katex'));
};

const splitText = (value: string, pattern: RegExp, markClassName: string[] | undefined): MarkableNode[] =>
  value
    .split(pattern)
    .map((part, index): MarkableNode | null => {
      if (!part) return null;
      if (index % 2 === 0) return { type: 'text', value: part };
      return {
        type: 'element',
        tagName: 'mark',
        properties: markClassName ? { className: markClassName } : {},
        children: [{ type: 'text', value: part }],
      };
    })
    .filter((node): node is MarkableNode => node !== null);

/**
 * Wraps every match of `pattern` in a text node under `node` in a `mark` element, in place.
 * A match split across two elements (half of it bold) is not marked.
 * `markClassName` is for react-syntax-highlighter, whose renderer requires a className array.
 */
export const markSearchMatches = (node: MarkableNode, pattern: RegExp, markClassName?: string[]): void => {
  if (!node.children || isSkipped(node)) return;
  node.children = node.children.flatMap(child => {
    if (child.type === 'text' && typeof child.value === 'string') {
      return splitText(child.value, pattern, markClassName);
    }
    markSearchMatches(child, pattern, markClassName);
    return [child];
  });
};

/**
 * rehype plugin that marks a search term wherever it appears in rendered markdown text: paragraphs,
 * headings, list items, emphasis, links, inline code and table cells. Runs as a tree transform so a
 * changing search term never changes a component's identity, which would remount the subtree (and
 * with it an approved inline image). Place it after rehype-katex so the math is already rendered.
 */
export const rehypeSearchHighlight =
  ({ search }: { search?: string } = {}) =>
  (tree: MarkableNode) => {
    const pattern = searchPattern(search);
    if (pattern) markSearchMatches(tree, pattern);
  };
