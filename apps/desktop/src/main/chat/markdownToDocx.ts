import { parseMarkdown, safeLinkUrl, type MdNode } from './markdownTree';

import type { IRunOptions } from 'docx';

type Docx = typeof import('docx');
type Run = InstanceType<Docx['TextRun']> | InstanceType<Docx['ExternalHyperlink']>;
type Block = InstanceType<Docx['Paragraph']> | InstanceType<Docx['Table']>;

type RunStyle = Pick<IRunOptions, 'bold' | 'italics' | 'strike' | 'color' | 'underline'>;

interface Context {
  d: Docx;
  /** One entry per ordered list, so each restarts at 1. */
  orderedLists: { reference: string; start: number }[];
  /** Left indent in twips for nested content: list levels and block quotes. */
  indent: number;
  /** Inside a block quote, whose paragraphs get a left rule. */
  quoted: boolean;
}

const MONO = 'Consolas';
const MAX_LIST_LEVELS = 9;
const QUOTE_STEP = 360;
const LIST_INDENT = 720;
// Text width of the default page (A4 less 1-inch margins) in twips; renderers lay out from the column grid, not the table width.
const TABLE_WIDTH = 9026;
const BODY_SPACING = { after: 120 };

function inlineRuns(ctx: Context, nodes: readonly MdNode[], style: RunStyle = {}): Run[] {
  const { d } = ctx;
  return nodes.flatMap((node): Run[] => {
    const children = node.children ?? [];
    switch (node.type) {
      case 'text':
        return [new d.TextRun({ text: node.value ?? '', ...style })];
      case 'strong':
        return inlineRuns(ctx, children, { ...style, bold: true });
      case 'emphasis':
        return inlineRuns(ctx, children, { ...style, italics: true });
      case 'delete':
        return inlineRuns(ctx, children, { ...style, strike: true });
      case 'inlineCode':
        return [
          new d.TextRun({
            text: node.value ?? '',
            font: MONO,
            shading: { type: d.ShadingType.CLEAR, fill: 'F0F0F0', color: 'auto' },
            ...style,
          }),
        ];
      case 'break':
        return [new d.TextRun({ break: 1 })];
      case 'link': {
        const link = safeLinkUrl(node.url);
        if (!link) return inlineRuns(ctx, children, style);
        const linkStyle = { ...style, color: '0563C1', underline: { type: d.UnderlineType.SINGLE } };
        return [new d.ExternalHyperlink({ link, children: inlineRuns(ctx, children, linkStyle) })];
      }
      case 'image':
        return [new d.TextRun({ text: `[image${node.alt ? `: ${node.alt}` : ''}]`, italics: true })];
      default:
        return children.length
          ? inlineRuns(ctx, children, style)
          : node.value
            ? [new d.TextRun({ text: node.value, ...style })]
            : [];
    }
  });
}

function codeParagraph(ctx: Context, code: string): Block {
  const { d } = ctx;
  const lines = code.split('\n');
  return new d.Paragraph({
    children: lines.map((line, index) => new d.TextRun({ text: line, font: MONO, size: 20, break: index ? 1 : 0 })),
    shading: { type: d.ShadingType.CLEAR, fill: 'F5F5F5', color: 'auto' },
    indent: { left: ctx.indent },
    spacing: BODY_SPACING,
  });
}

function tableBlock(ctx: Context, node: MdNode): Block {
  const { d } = ctx;
  const rows = (node.children ?? []).map(
    (row, rowIndex) =>
      new d.TableRow({
        tableHeader: rowIndex === 0,
        children: (row.children ?? []).map(
          cell =>
            new d.TableCell({
              children: [
                new d.Paragraph({
                  children: inlineRuns(ctx, cell.children ?? [], rowIndex === 0 ? { bold: true } : {}),
                }),
              ],
            })
        ),
      })
  );
  const columns = Math.max(1, ...(node.children ?? []).map(row => row.children?.length ?? 0));
  return new d.Table({
    rows,
    width: { size: TABLE_WIDTH, type: d.WidthType.DXA },
    columnWidths: Array.from({ length: columns }, () => Math.floor(TABLE_WIDTH / columns)),
  });
}

function listBlocks(ctx: Context, list: MdNode, level: number): Block[] {
  let reference = 'bullets';
  if (list.ordered) {
    reference = `ordered-${ctx.orderedLists.length}`;
    ctx.orderedLists.push({ reference, start: list.start ?? 1 });
  }
  const depth = Math.min(level, MAX_LIST_LEVELS - 1);
  return (list.children ?? []).flatMap(item => {
    const marker = item.checked === true ? '[x] ' : item.checked === false ? '[ ] ' : '';
    const numbered = (runs: Run[]): Block =>
      new ctx.d.Paragraph({
        children: [...(marker ? [new ctx.d.TextRun({ text: marker })] : []), ...runs],
        numbering: { reference, level: depth },
        indent: { left: ctx.indent + LIST_INDENT + depth * 360, hanging: 360 },
        spacing: { after: 60 },
      });
    const children = item.children ?? [];
    const blocks = children.flatMap((child, index): Block[] => {
      if (child.type === 'paragraph' && index === 0) return [numbered(inlineRuns(ctx, child.children ?? []))];
      if (child.type === 'list') return listBlocks(ctx, child, level + 1);
      return blockNodes({ ...ctx, indent: ctx.indent + LIST_INDENT + depth * 360 }, [child]);
    });
    // An item that opens with a code block, heading or quote still needs its own number and box.
    return children[0]?.type === 'paragraph' ? blocks : [numbered([]), ...blocks];
  });
}

function blockNodes(ctx: Context, nodes: readonly MdNode[]): Block[] {
  const { d } = ctx;
  const headings = [
    d.HeadingLevel.HEADING_1,
    d.HeadingLevel.HEADING_2,
    d.HeadingLevel.HEADING_3,
    d.HeadingLevel.HEADING_4,
    d.HeadingLevel.HEADING_5,
    d.HeadingLevel.HEADING_6,
  ];
  return nodes.flatMap((node): Block[] => {
    switch (node.type) {
      case 'heading':
        return [
          new d.Paragraph({
            heading: headings[Math.min(Math.max(node.depth ?? 1, 1), 6) - 1],
            children: inlineRuns(ctx, node.children ?? []),
            spacing: { before: 240, after: 120 },
          }),
        ];
      case 'paragraph':
        return [
          new d.Paragraph({
            children: inlineRuns(ctx, node.children ?? []),
            indent: { left: ctx.indent },
            spacing: BODY_SPACING,
            border: ctx.quoted
              ? { left: { style: d.BorderStyle.SINGLE, size: 12, color: 'BBBBBB', space: 8 } }
              : undefined,
          }),
        ];
      case 'code':
        return [codeParagraph(ctx, node.value ?? '')];
      case 'blockquote':
        return blockNodes({ ...ctx, indent: ctx.indent + QUOTE_STEP, quoted: true }, node.children ?? []);
      case 'list':
        return listBlocks(ctx, node, 0);
      case 'table':
        return [tableBlock(ctx, node), new d.Paragraph({ children: [], spacing: BODY_SPACING })];
      case 'thematicBreak':
        return [
          new d.Paragraph({
            children: [],
            border: { bottom: { style: d.BorderStyle.SINGLE, size: 6, color: 'BBBBBB', space: 1 } },
            spacing: BODY_SPACING,
          }),
        ];
      default:
        if (node.children?.length) return blockNodes(ctx, node.children);
        return node.value
          ? [new d.Paragraph({ children: [new d.TextRun({ text: node.value })], spacing: BODY_SPACING })]
          : [];
    }
  });
}

function numberingLevels(d: Docx, format: 'bullet' | 'decimal', start = 1) {
  const bullets = ['\u2022', '\u25E6', '\u25AA'];
  return Array.from({ length: MAX_LIST_LEVELS }, (_, level) => ({
    level,
    format: format === 'bullet' ? d.LevelFormat.BULLET : d.LevelFormat.DECIMAL,
    text: format === 'bullet' ? bullets[level % bullets.length] : `%${level + 1}.`,
    start,
    alignment: d.AlignmentType.LEFT,
    style: { paragraph: { indent: { left: 720 + level * 360, hanging: 360 } } },
  }));
}

// Characters XML 1.0 forbids, lone surrogates included (terminal escapes pasted into a chat are the usual source); Word refuses a file that holds one.
// eslint-disable-next-line no-control-regex -- control characters are exactly what is being removed
const XML_ILLEGAL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uD800-\uDFFF\uFFFE\uFFFF]/gu;

/** Writes Markdown (GFM) as a .docx file's bytes. `docx` loads only when an export is asked for. */
export async function markdownToDocx(markdown: string): Promise<Buffer> {
  const [d, tree] = await Promise.all([import('docx'), parseMarkdown(markdown.replace(XML_ILLEGAL, ''))]);
  const ctx: Context = { d, orderedLists: [], indent: 0, quoted: false };
  const children = blockNodes(ctx, tree.children ?? []);
  const document = new d.Document({
    numbering: {
      config: [
        { reference: 'bullets', levels: numberingLevels(d, 'bullet') },
        ...ctx.orderedLists.map(({ reference, start }) => ({
          reference,
          levels: numberingLevels(d, 'decimal', start),
        })),
      ],
    },
    styles: { default: { document: { run: { font: 'Calibri', size: 22 } } } },
    sections: [{ children: children.length ? children : [new d.Paragraph({ children: [] })] }],
  });
  return d.Packer.toBuffer(document);
}
