import { deflateSync } from 'node:zlib';
import { describe, it, expect } from 'vitest';
import { ChatModels, type IMessage } from '@bike4mind/common';
import AnthropicBedrockBackend from './anthropic';

// Padding stands in for page content: counted as text, ~4 MB of base64 is over any context window.
const pdf = (pageObjects: number, paddingBytes = 3_000_000): string =>
  Buffer.from(
    '%PDF-1.4\n<< /Type /Pages /Count 1 >>\n' + '<< /Type /Page >>\n'.repeat(pageObjects) + 'x'.repeat(paddingBytes)
  ).toString('base64');

const PAGE_OBJECT = '<< /Type /Page >>\n';

// PDF 1.5+ layout: page objects deflated inside object streams, optionally with some saved in plain form.
const compressedPdf = (streams: string[], plainPages = 0): string =>
  Buffer.concat([
    Buffer.from('%PDF-1.5\n'),
    ...streams.flatMap(content => [
      Buffer.from('<< /Type /ObjStm /Filter /FlateDecode >>\nstream\n'),
      deflateSync(content),
      Buffer.from('\nendstream\n'),
    ]),
    Buffer.from(PAGE_OBJECT.repeat(plainPages)),
  ]).toString('base64');

const pdfBlock = (data: string) => ({
  type: 'document',
  source: { type: 'base64', media_type: 'application/pdf', data },
});

class RecordingBedrockBackend extends AnthropicBedrockBackend {
  sentBodies: string[] = [];
  sendError: Error | undefined;

  protected override updateClientForModel(_model: string): void {
    // no real client is needed
  }

  protected override async invokeModel(input: { body: string }): Promise<{ body?: Uint8Array }> {
    if (this.sendError) throw this.sendError;
    this.sentBodies.push(input.body);
    const response = {
      content: [{ type: 'text', text: 'a report' }],
      stop_reason: 'end_turn',
      usage: { input_tokens: 9000, output_tokens: 2 },
    };
    return { body: new TextEncoder().encode(JSON.stringify(response)) };
  }
}

const estimate = (block: unknown): number =>
  (new RecordingBedrockBackend() as unknown as { estimateInputTokens(body: string): number }).estimateInputTokens(
    JSON.stringify({ messages: [{ role: 'user', content: [block] }] })
  );

const complete = (backend: RecordingBedrockBackend, messages: unknown[]) =>
  backend.complete(ChatModels.CLAUDE_5_SONNET_BEDROCK, messages as IMessage[], { stream: false }, async () => {});

describe('Bedrock context pre-flight with PDF documents', () => {
  it('sends a large PDF to the model instead of pruning it as oversized text', async () => {
    const backend = new RecordingBedrockBackend();
    const data = pdf(3);

    await complete(backend, [
      { role: 'user', content: [pdfBlock(data)] },
      { role: 'user', content: 'Summarize this report.' },
    ]);

    expect(backend.sentBodies).toHaveLength(1);
    expect(backend.sentBodies[0]).toContain(data);
  });

  it.each([
    ['a PDF block', pdfBlock(pdf(10))],
    ['a PDF nested in a tool_result', { type: 'tool_result', content: [pdfBlock(pdf(10))] }],
  ])('charges per page for %s', (_name, block) => {
    const tokens = estimate(block);

    expect(tokens).toBeGreaterThanOrEqual(30_000);
    expect(tokens).toBeLessThan(30_100);
  });

  it('sizes a PDF by its bytes when no page object is readable', () => {
    const tokens = estimate(pdfBlock(pdf(0, 1_000_000)));

    expect(tokens).toBeGreaterThanOrEqual(33_000);
    expect(tokens).toBeLessThan(33_100);
  });

  it.each([
    ['in one object stream', compressedPdf([PAGE_OBJECT.repeat(40)])],
    ['across object streams', compressedPdf([PAGE_OBJECT.repeat(25), PAGE_OBJECT.repeat(15)])],
    ['with one page also saved in plain form', compressedPdf([PAGE_OBJECT.repeat(40)], 1)],
  ])('counts compressed pages %s', (_name, data) => {
    const tokens = estimate(pdfBlock(data));

    expect(tokens).toBeGreaterThanOrEqual(120_000);
    expect(tokens).toBeLessThan(120_100);
  });

  it('stops inflating at the byte limit and keeps the pages already counted', () => {
    const oversized = PAGE_OBJECT + ' '.repeat(20_000_000);

    const tokens = estimate(pdfBlock(compressedPdf([PAGE_OBJECT.repeat(10), oversized])));

    expect(tokens).toBeGreaterThanOrEqual(30_000);
    expect(tokens).toBeLessThan(30_100);
  });

  it('still counts a plain-text document source as text', () => {
    const data = 'a'.repeat(40_000);

    const tokens = estimate({ type: 'document', source: { type: 'text', media_type: 'text/plain', data } });

    expect(tokens).toBeGreaterThan(10_000);
  });
});

describe('Bedrock context overflow wording', () => {
  it.each(['Input is too long for requested model.', 'prompt is too long: 210000 tokens > 200000 maximum'])(
    'surfaces "%s" as a context overflow',
    async message => {
      const backend = new RecordingBedrockBackend();
      backend.sendError = Object.assign(new Error(message), { name: 'ValidationException' });

      await expect(complete(backend, [{ role: 'user', content: 'Hello' }])).rejects.toThrow('Context overflow');
    }
  );
});
