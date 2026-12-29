import { describe, expect, it } from 'vitest';
import { AWAITING_MODEL_STATUS } from '@bike4mind/common';
import { OPTIMISTIC_GENERATING_STATUS } from '@client/app/hooks/chatCompletionState';
import { isThinkingSilently, wasStoppedBeforeReply } from './silentThinking';

const produced = [
  ['answer text', { replies: ['Hello'] }],
  ['visible reasoning', { replies: ['<think>Weighing options'] }],
  ['legacy reply text', { reply: 'Hello' }],
  ['a tool step', { promptMeta: { functionCalls: [{ name: 'web_search' }] } }],
  ['an image', { images: ['a.png'] }],
  ['a video', { videos: ['a.mp4'] }],
  ['a generation job', { generationJobs: [{ id: 'job-1', kind: 'video' }] }],
  ['a legacy video job', { videoJobIds: ['job-1'] }],
  ['deep research progress', { deepResearchState: { completed: false } }],
  ['an error reply', { type: 'error', replies: ['Something went wrong'] }],
] as const;

describe('isThinkingSilently', () => {
  it.each([undefined, null, AWAITING_MODEL_STATUS, OPTIMISTIC_GENERATING_STATUS])(
    'is true for an empty running turn with status %j',
    status => {
      expect(isThinkingSilently({ status: 'running', replies: ['', ' '] }, status)).toBe(true);
    }
  );

  it('leaves a status that names other work alone', () => {
    expect(isThinkingSilently({ status: 'running' }, 'AI service is slow, retrying...')).toBe(false);
  });

  it.each(produced)('is false once the turn has %s', (_label, turn) => {
    expect(isThinkingSilently({ status: 'running', ...turn } as never, AWAITING_MODEL_STATUS)).toBe(false);
  });
});

describe('wasStoppedBeforeReply', () => {
  it('is true for a stopped turn with nothing to show', () => {
    expect(wasStoppedBeforeReply({ status: 'stopped', replies: [], images: [] })).toBe(true);
  });

  it.each(['running', 'done'] as const)('is false for an empty %s turn', status => {
    expect(wasStoppedBeforeReply({ status })).toBe(false);
  });

  it.each(produced)('is false when the stopped turn has %s', (_label, turn) => {
    expect(wasStoppedBeforeReply({ status: 'stopped', ...turn } as never)).toBe(false);
  });
});

it('says nothing about thinking on an image turn', () => {
  const turn = { promptMeta: { model: { name: 'image-model', type: 'image' } } } as never as object;
  expect(isThinkingSilently({ status: 'running', ...turn }, null)).toBe(false);
  expect(wasStoppedBeforeReply({ status: 'stopped', ...turn })).toBe(false);
});

it('does not call a reply-less voice exchange stopped', () => {
  expect(wasStoppedBeforeReply({ status: 'stopped', promptMeta: { session: { inputMode: 'voice' } } } as never)).toBe(
    false
  );
});
