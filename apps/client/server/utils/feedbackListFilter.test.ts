import { describe, expect, it } from 'vitest';
import { buildFeedbackListFilter } from './feedbackListFilter';

describe('buildFeedbackListFilter', () => {
  it('bounds createdAt inclusively by a custom range, either end optional', async () => {
    const from = '2026-11-01T00:00:00.000Z';
    const to = '2026-11-08T23:59:59.999Z';
    expect(await buildFeedbackListFilter({ createdFrom: from, createdTo: to }, {}, true)).toEqual({
      $and: [{}, { createdAt: { $gte: new Date(from), $lte: new Date(to) } }],
    });
    expect(await buildFeedbackListFilter({ createdTo: to }, {}, true)).toEqual({
      $and: [{}, { createdAt: { $lte: new Date(to) } }],
    });
  });

  it('maps hasComment to an equality on contentStored, false included', async () => {
    expect(await buildFeedbackListFilter({ hasComment: true }, {}, true)).toEqual({
      $and: [{}, { contentStored: true }],
    });
    expect(await buildFeedbackListFilter({ hasComment: false }, {}, true)).toEqual({
      $and: [{}, { contentStored: false }],
    });
  });

  it('leaves out unverified reports when filtering by userId', async () => {
    expect(await buildFeedbackListFilter({ userId: 'u1' }, {}, true)).toEqual({
      $and: [{}, { userId: 'u1' }, { userIdVerified: { $ne: false } }],
    });
  });

  it('narrows mine to the viewer, and to nothing when there is no viewer', async () => {
    expect(await buildFeedbackListFilter({ mine: true }, {}, true, 'admin1')).toEqual({
      $and: [{}, { assigneeId: 'admin1' }],
    });
    expect(await buildFeedbackListFilter({ mine: true }, {}, true)).toEqual({ $and: [{}, { _id: { $in: [] } }] });
  });

  it('narrows to one bug reason', async () => {
    expect(await buildFeedbackListFilter({ bugReason: 'slow' }, {}, true)).toEqual({
      $and: [{}, { bugReason: 'slow' }],
    });
  });
});
