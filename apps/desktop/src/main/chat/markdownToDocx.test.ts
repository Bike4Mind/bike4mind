import { describe, expect, it } from 'vitest';
import { markdownToDocx } from './markdownToDocx';
import { readZipEntry } from './zipEntry.testUtil';

async function documentXml(markdown: string): Promise<string> {
  return readZipEntry(await markdownToDocx(markdown), 'word/document.xml');
}

describe('markdownToDocx', () => {
  it('writes a zip with the Word document parts', async () => {
    const file = await markdownToDocx('hello');
    expect(file.subarray(0, 2).toString()).toBe('PK');
    expect(readZipEntry(file, '[Content_Types].xml')).toContain('wordprocessingml.document.main');
  });

  it('maps headings, emphasis, strikethrough and inline code to styled runs', async () => {
    const xml = await documentXml('# Title\n\nsome **bold**, _italic_, ~~gone~~ and `code`\n');
    expect(xml).toContain('w:val="Heading1"');
    expect(xml).toMatch(/<w:b\/>.*bold/s);
    expect(xml).toMatch(/<w:i\/>.*italic/s);
    expect(xml).toMatch(/<w:strike\/>.*gone/s);
    expect(xml).toContain('Consolas');
  });

  it('keeps a lone tilde as text, not strikethrough', async () => {
    const xml = await documentXml('about ~5 minutes, then ~10 more');
    expect(xml).not.toContain('<w:strike/>');
    expect(xml).toContain('~5 minutes, then ~10 more');
  });

  it('numbers each ordered list from its own start and nests bullets', async () => {
    const xml = await documentXml('1. one\n2. two\n\ntext\n\n1. again\n\n- a\n  - b\n');
    const numbering = [...xml.matchAll(/<w:numId w:val="(\d+)"\/>/g)].map(match => match[1]);
    expect(new Set(numbering).size).toBe(3);
    expect(xml).toContain('<w:ilvl w:val="1"/>');
  });

  it('writes a fenced block line by line in a monospace font', async () => {
    const xml = await documentXml('```ts\nconst a = 1;\nconst b = 2;\n```\n');
    expect(xml).toContain('const a = 1;');
    expect(xml).toContain('const b = 2;');
    expect(xml).toContain('<w:br/>');
  });

  it('writes a GFM table with a header row', async () => {
    const xml = await documentXml('| a | b |\n| - | - |\n| 1 | 2 |\n');
    expect(xml).toContain('<w:tbl>');
    expect(xml).toContain('<w:tblHeader/>');
    expect(xml.match(/<w:tc>/g)).toHaveLength(4);
    expect(xml).toContain('<w:tblW w:type="dxa" w:w="9026"/>');
    expect(xml).toContain('<w:tblGrid><w:gridCol w:w="4513"/><w:gridCol w:w="4513"/></w:tblGrid>');
  });

  it('keeps web and mail links live and flattens any other scheme to text', async () => {
    const file = await markdownToDocx('[site](https://example.com) [bad](javascript:alert(1)) [mail](mailto:a@b.co)');
    const relationships = readZipEntry(file, 'word/_rels/document.xml.rels');
    expect(relationships).toContain('https://example.com');
    expect(relationships).toContain('mailto:a@b.co');
    expect(relationships).not.toContain('javascript');
    expect(readZipEntry(file, 'word/document.xml')).toContain('bad');
  });

  it('still opens for an empty document and for block quotes, rules and task lists', async () => {
    expect((await markdownToDocx('')).subarray(0, 2).toString()).toBe('PK');
    const xml = await documentXml('> quoted\n\n---\n\n- [x] done\n- [ ] todo\n');
    expect(xml).toContain('quoted');
    expect(xml).toContain('[x] ');
    expect(xml).toContain('[ ] ');
  });

  it('drops characters XML forbids so Word can open the file', async () => {
    const xml = await documentXml('red \u001b[31mtext\u0000 and \u0008more\n\n```\nline\u000b\n```\n');
    // eslint-disable-next-line no-control-regex -- asserting none survive
    expect(xml).not.toMatch(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/);
    expect(xml).toContain('[31mtext and more');
  });

  it('drops lone surrogates but keeps paired ones', async () => {
    const xml = await documentXml('a\uD800b \uDFFFc \u{1F600}');
    expect(xml).toContain('ab c \u{1F600}');
  });

  it('numbers a list item that opens with a code block', async () => {
    const xml = await documentXml('1. ```sh\n   ls\n   ```\n2. two\n');
    expect(xml.match(/<w:numPr>/g)).toHaveLength(2);
    expect(xml).toContain('ls');
    expect(xml).toContain('two');
  });

  it('starts an ordered list at its own number', async () => {
    const numbering = readZipEntry(await markdownToDocx('3. three\n4. four\n'), 'word/numbering.xml');
    expect(numbering).toContain('<w:start w:val="3"/>');
  });

  it("indents list items inside a quote and a list item's second block", async () => {
    const quoted = await documentXml('> - in a quote\n');
    expect(quoted).toMatch(/<w:ind w:left="1080"/);
    const continued = await documentXml('- item\n\n  ```\n  code\n  ```\n');
    expect(continued).toMatch(/<w:ind w:left="720"/);
    expect(continued).toContain('code');
  });

  it('keeps bold and code formatting inside a live link label', async () => {
    const xml = await documentXml('see [**bold** and `code` label](https://example.com)');
    const link = xml.match(/<w:hyperlink[\s\S]*?<\/w:hyperlink>/)?.[0] ?? '';
    expect(link).toContain('<w:b/>');
    expect(link).toContain('bold');
    expect(link).toContain('Consolas');
    expect(link).toContain('0563C1');
  });

  it('turns a single newline in prose into a line break, as the chat shows it', async () => {
    const xml = await documentXml('Line 1\nLine 2\nLine 3');
    expect(xml.match(/<w:br\/>/g)).toHaveLength(2);
    expect(xml).not.toMatch(/<w:t[^>]*>[^<]*Line 1\nLine 2/);
  });
});
