import { describe, expect, it } from 'vitest';
import { defaultStudioTimeline, type StudioShot } from '@bike4mind/common';
import { directFollowUps } from './directFollowUps';
import { directProgress } from './useDirectRunProgress';

const assembled = directProgress(
  [
    {
      iteration: 0,
      step: { type: 'observation', content: '{}', metadata: { toolName: 'production_assemble', timestamp: 0 } },
      isComplete: true,
      receivedAt: 0,
    },
  ],
  { isActive: false, shotCount: 2 }
);
const failed = directProgress(
  [
    {
      iteration: 0,
      step: { type: 'observation', content: 'Error: x', metadata: { toolName: 'production_add_audio', timestamp: 0 } },
      isComplete: true,
      receivedAt: 0,
    },
  ],
  { isActive: false, shotCount: 0 }
);

const shots: StudioShot[] = [
  { id: 's1', title: 'Hook', fileIds: ['f'], chosenFileId: 'f' },
  { id: 's2', title: 'Product', fileIds: [] },
];

const ids = (chips: ReturnType<typeof directFollowUps>) => chips.map(chip => chip.id);

describe('directFollowUps', () => {
  it('offers edits and Export once the video is assembled', () => {
    const chips = directFollowUps({ shots, timeline: defaultStudioTimeline('ad_campaign') }, assembled);
    expect(ids(chips)).toEqual(['shorter', 'redo-shot', 'music', 'captions', 'export']);
    expect(chips.find(chip => chip.id === 'redo-shot')).toMatchObject({ label: 'Redo shot 2' });
  });

  it('offers a retry for a failed step and no Export', () => {
    const chips = directFollowUps({ shots: [], timeline: defaultStudioTimeline('blank') }, failed);
    expect(ids(chips)).toEqual(['retry', 'music', 'captions']);
    expect(chips[0]).toMatchObject({ message: expect.stringContaining('audio') });
  });
});
