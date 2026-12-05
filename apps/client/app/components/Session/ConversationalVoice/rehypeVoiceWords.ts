// Wraps each word of a streaming voice reply in a span so it can fade in as the agent says it.
// Code, preformatted text and KaTeX output stay untouched.

export const VOICE_WORD_CLASS = 'b4m-voice-w';

type HastNode = {
  type: string;
  tagName?: string;
  value?: string;
  properties?: Record<string, unknown>;
  children?: HastNode[];
};

const SKIP_TAGS = new Set(['code', 'pre', 'script', 'style']);

function isSkipped(node: HastNode): boolean {
  if (node.tagName && SKIP_TAGS.has(node.tagName)) return true;
  const className = node.properties?.className;
  const classes = Array.isArray(className) ? className : typeof className === 'string' ? className.split(' ') : [];
  return classes.some(c => typeof c === 'string' && c.startsWith('katex'));
}

function splitWords(value: string): HastNode[] {
  return value
    .split(/(\s+)/)
    .filter(part => part !== '')
    .map(part =>
      /^\s+$/.test(part)
        ? { type: 'text', value: part }
        : {
            type: 'element',
            tagName: 'span',
            properties: { className: [VOICE_WORD_CLASS] },
            children: [{ type: 'text', value: part }],
          }
    );
}

function wrap(node: HastNode): void {
  if (!node.children || isSkipped(node)) return;
  node.children = node.children.flatMap(child => {
    if (child.type === 'text' && child.value) return splitWords(child.value);
    wrap(child);
    return [child];
  });
}

export function rehypeVoiceWords() {
  return (tree: HastNode) => wrap(tree);
}
