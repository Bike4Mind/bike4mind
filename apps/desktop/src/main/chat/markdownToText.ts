import { nodeText, parseMarkdown, safeLinkUrl, type MdNode } from './markdownTree';

function inline(nodes: readonly MdNode[]): string {
  return nodes
    .map(node => {
      if (node.type === 'link') {
        const text = inline(node.children ?? []);
        const url = safeLinkUrl(node.url);
        return url && url !== text ? `${text} (${url})` : text;
      }
      if (node.type === 'image') return `[image${node.alt ? `: ${node.alt}` : ''}]`;
      return node.children ? inline(node.children) : nodeText(node);
    })
    .join('');
}

function prefixLines(text: string, first: string, rest: string): string {
  return text
    .split('\n')
    .map((line, index) => (index === 0 ? first : rest) + line)
    .join('\n');
}

/** A list item's blocks, a nested list directly under its line rather than after a blank one. */
function itemText(children: readonly MdNode[]): string {
  return children.reduce(
    (text, child, index) =>
      index === 0 ? block([child]) : `${text}${child.type === 'list' ? '\n' : '\n\n'}${block([child])}`,
    ''
  );
}

function block(nodes: readonly MdNode[]): string {
  return nodes
    .map(node => {
      const children = node.children ?? [];
      switch (node.type) {
        case 'heading':
        case 'paragraph':
          return inline(children);
        case 'code':
          return node.value ?? '';
        case 'blockquote':
          return prefixLines(block(children), '> ', '> ');
        case 'list': {
          const first = node.ordered ? (node.start ?? 1) : 0;
          return children
            .map((item, index) => {
              const marker = node.ordered ? `${first + index}. ` : '- ';
              const box = item.checked === true ? '[x] ' : item.checked === false ? '[ ] ' : '';
              return prefixLines(`${box}${itemText(item.children ?? [])}`, marker, ' '.repeat(marker.length));
            })
            .join('\n');
        }
        case 'table':
          return children
            .map(row => (row.children ?? []).map(cell => inline(cell.children ?? [])).join(' | '))
            .join('\n');
        case 'thematicBreak':
          return '---';
        default:
          return children.length ? block(children) : nodeText(node);
      }
    })
    .filter(text => text !== '')
    .join('\n\n');
}

/** Writes Markdown as plain text: structure kept by indentation and list markers, the markup itself dropped. */
export async function markdownToText(markdown: string): Promise<string> {
  const tree = await parseMarkdown(markdown);
  return `${block(tree.children ?? [])}\n`;
}
