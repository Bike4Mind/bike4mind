import { describe, expect, it } from 'vitest';
import type { CompletionMessage } from './completions';
import { BATCHED_IMAGES, dropOldImages, toolImageTurn } from './toolImageTurns';

function wireWithAttachment(): CompletionMessage[] {
  return [
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'scene', content: 'Rendered.' }] },
    toolImageTurn('Rendered frame', [{ data: 'A'.repeat(12), mediaType: 'image/png' }]),
    { role: 'assistant', content: 'The frame is ready.' },
    {
      role: 'user',
      content: [
        { type: 'text', text: 'Use this reference next.' },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'B'.repeat(16) } },
      ],
    },
  ];
}

describe('dropOldImages', () => {
  it('keeps the latest tool image when it fits under the cap with the attachment', () => {
    const wire = wireWithAttachment();
    expect(dropOldImages(wire, { ...BATCHED_IMAGES, maxChars: 28, keepChars: 6 })).toEqual(new Set());
    expect(wire).toEqual(wireWithAttachment());
  });

  it('drops even the latest tool image if it and the attachment exceed the cap', () => {
    const wire = wireWithAttachment();
    const attachment = wire[3];
    expect(dropOldImages(wire, { ...BATCHED_IMAGES, maxChars: 27, keepChars: 6 })).toEqual(new Set(['scene']));
    expect(wire[1]).toEqual(toolImageTurn('Rendered frame', null));
    expect(wire[3]).toBe(attachment);
  });
});
