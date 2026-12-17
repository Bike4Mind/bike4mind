/** The slice of an mdast node the export writers read; kept local so no type package is needed. */
export interface MdNode {
  type: string;
  value?: string;
  children?: MdNode[];
  depth?: number;
  ordered?: boolean;
  start?: number | null;
  url?: string;
  alt?: string | null;
  lang?: string | null;
  checked?: boolean | null;
  spread?: boolean | null;
  align?: (string | null)[] | null;
}

/**
 * GFM on, with `~~` only for strikethrough so a lone `~` in prose stays text. Single newlines
 * become breaks, as in the chat renderer (ReplyMarkdown). remark-breaks is a transform, so the
 * tree has to be run through the processor; `parse` alone never applies it.
 */
export async function parseMarkdown(markdown: string): Promise<MdNode> {
  const [{ unified }, { default: remarkParse }, { default: remarkGfm }, { default: remarkBreaks }] = await Promise.all([
    import('unified'),
    import('remark-parse'),
    import('remark-gfm'),
    import('remark-breaks'),
  ]);
  const processor = unified().use(remarkParse).use(remarkGfm, { singleTilde: false }).use(remarkBreaks);
  return processor.runSync(processor.parse(markdown)) as unknown as MdNode;
}

/** Only web and mail links are kept live in an exported file; anything else is written as plain text. */
export function safeLinkUrl(url: string | undefined): string | null {
  if (!url) return null;
  try {
    const { protocol } = new URL(url);
    return protocol === 'http:' || protocol === 'https:' || protocol === 'mailto:' ? url : null;
  } catch {
    return null;
  }
}

/** The text a node reads as, for places that cannot carry formatting. */
export function nodeText(node: MdNode): string {
  if (node.type === 'break') return '\n';
  if (node.children) return node.children.map(nodeText).join('');
  return node.value ?? node.alt ?? '';
}
