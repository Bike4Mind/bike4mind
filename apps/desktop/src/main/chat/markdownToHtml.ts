import { nodeText, parseMarkdown, safeLinkUrl, type MdNode } from './markdownTree';

const ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, char => ESCAPES[char]);
}

function inline(nodes: readonly MdNode[]): string {
  return nodes
    .map(node => {
      const children = node.children ?? [];
      switch (node.type) {
        case 'text':
          return escapeHtml(node.value ?? '');
        case 'strong':
          return `<strong>${inline(children)}</strong>`;
        case 'emphasis':
          return `<em>${inline(children)}</em>`;
        case 'delete':
          return `<del>${inline(children)}</del>`;
        case 'inlineCode':
          return `<code>${escapeHtml(node.value ?? '')}</code>`;
        case 'break':
          return '<br>';
        case 'link': {
          const href = safeLinkUrl(node.url);
          return href ? `<a href="${escapeHtml(href)}">${inline(children)}</a>` : inline(children);
        }
        case 'image':
          return escapeHtml(`[image${node.alt ? `: ${node.alt}` : ''}]`);
        default:
          return children.length ? inline(children) : escapeHtml(node.value ?? '');
      }
    })
    .join('');
}

function block(nodes: readonly MdNode[]): string {
  return nodes
    .map(node => {
      const children = node.children ?? [];
      switch (node.type) {
        case 'heading': {
          const level = Math.min(Math.max(node.depth ?? 1, 1), 6);
          return `<h${level}>${inline(children)}</h${level}>`;
        }
        case 'paragraph':
          return `<p>${inline(children)}</p>`;
        case 'code':
          return `<pre><code>${escapeHtml(node.value ?? '')}</code></pre>`;
        case 'blockquote':
          return `<blockquote>${block(children)}</blockquote>`;
        case 'list': {
          const tag = node.ordered ? 'ol' : 'ul';
          const start =
            node.ordered && node.start != null && node.start !== 1 ? ` start="${Math.trunc(node.start)}"` : '';
          const loose = node.spread === true || children.some(item => item.spread === true);
          const items = children.map(item => {
            const box = item.checked === true ? '[x] ' : item.checked === false ? '[ ] ' : '';
            const [first, ...rest] = item.children ?? [];
            if (!loose && first?.type === 'paragraph')
              return `<li>${box}${inline(first.children ?? [])}${block(rest)}</li>`;
            return `<li>${box}${block(item.children ?? [])}</li>`;
          });
          return `<${tag}${start}>${items.join('')}</${tag}>`;
        }
        case 'table': {
          const rows = children.map((row, rowIndex) => {
            const cell = rowIndex === 0 ? 'th' : 'td';
            return `<tr>${(row.children ?? []).map(entry => `<${cell}>${inline(entry.children ?? [])}</${cell}>`).join('')}</tr>`;
          });
          return `<table>${rows.join('')}</table>`;
        }
        case 'thematicBreak':
          return '<hr>';
        default:
          return children.length ? block(children) : node.value ? `<p>${escapeHtml(nodeText(node))}</p>` : '';
      }
    })
    .join('\n');
}

const STYLE = `
body { font: 16px/1.6 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; color: #1f2328; background: #ffffff; max-width: 820px; margin: 2rem auto; padding: 0 1.25rem; }
h1, h2, h3, h4, h5, h6 { line-height: 1.25; margin: 1.6em 0 0.5em; }
h1 { font-size: 1.8em; margin-top: 0; }
h2 { font-size: 1.3em; border-bottom: 1px solid #d8dee4; padding-bottom: 0.3em; }
pre { background: #f6f8fa; border-radius: 6px; padding: 12px 14px; overflow-x: auto; }
code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 0.9em; }
:not(pre) > code { background: #eff1f3; border-radius: 4px; padding: 0.15em 0.35em; }
blockquote { margin: 1em 0; padding: 0 1em; color: #59636e; border-left: 4px solid #d1d9e0; }
table { border-collapse: collapse; margin: 1em 0; }
th, td { border: 1px solid #d1d9e0; padding: 6px 12px; text-align: left; }
th { background: #f6f8fa; }
a { color: #0969da; }
hr { border: 0; border-top: 1px solid #d8dee4; margin: 1.5em 0; }
`;

/** Writes Markdown (GFM) as one self-contained, light-themed HTML page. Raw HTML in the source is shown as text. */
export async function markdownToHtml(markdown: string, title: string): Promise<string> {
  const tree = await parseMarkdown(markdown);
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light">
<title>${escapeHtml(title)}</title>
<style>${STYLE}</style>
</head>
<body>
${block(tree.children ?? [])}
</body>
</html>
`;
}
