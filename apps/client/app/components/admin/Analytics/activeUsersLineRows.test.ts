import { describe, expect, it } from 'vitest';
import { buildActiveUsersLineRows, pendingDaysBeforePartial } from './activeUsersLineRows';

const day = (date: string, mau: number | null, partial = false) => ({
  day: date,
  partial,
  dau: mau == null ? null : 1,
  wau: mau == null ? null : 2,
  mau,
  apiDau: null,
});

describe('buildActiveUsersLineRows', () => {
  it('anchors the partial series on yesterday when it is rolled up', () => {
    const rows = buildActiveUsersLineRows([day('d1', 10), day('d2', 11), day('d3', 12, true)]);
    expect(rows.map(row => row.mauPartial)).toEqual([null, 11, 12]);
    expect(rows.map(row => row.mau)).toEqual([10, 11, null]);
  });

  it('anchors the partial series on the last rolled-up day when yesterday is missing', () => {
    const rows = buildActiveUsersLineRows([day('d1', 10), day('d2', null), day('d3', 12, true)]);
    expect(rows.map(row => row.mauPartial)).toEqual([10, null, 12]);
    expect(rows.map(row => row.dauPartial)).toEqual([1, null, 1]);
  });

  it('anchors each key on its own last value when the keys differ', () => {
    const rows = buildActiveUsersLineRows([
      { day: 'd1', partial: false, dau: 1, wau: 2, mau: 3, apiDau: null },
      { day: 'd2', partial: false, dau: null, wau: 4, mau: 5, apiDau: null },
      { day: 'd3', partial: true, dau: 6, wau: 7, mau: 8, apiDau: null },
    ]);
    expect(rows.map(row => row.dauPartial)).toEqual([1, null, 6]);
    expect(rows.map(row => row.wauPartial)).toEqual([null, 4, 7]);
    expect(rows.map(row => row.mauPartial)).toEqual([null, 5, 8]);
  });

  it('does not bridge a gap longer than yesterday', () => {
    const rows = buildActiveUsersLineRows([day('d1', 10), day('d2', null), day('d3', null), day('d4', 12, true)]);
    expect(rows.map(row => row.mauPartial)).toEqual([null, null, null, 12]);
  });

  it('draws no anchor when today has no value', () => {
    const rows = buildActiveUsersLineRows([day('d1', 10), day('d2', 11), day('d3', null, true)]);
    expect(rows.map(row => row.mauPartial)).toEqual([null, null, null]);
    expect(rows.map(row => row.dauPartial)).toEqual([null, null, null]);
  });

  it('leaves the partial series alone when there is nothing to anchor on', () => {
    const rows = buildActiveUsersLineRows([day('d1', null), day('d2', 12, true)]);
    expect(rows.map(row => row.mauPartial)).toEqual([null, 12]);
  });

  it('draws no partial series for a range without a partial day', () => {
    const rows = buildActiveUsersLineRows([day('d1', 10), day('d2', 11)]);
    expect(rows.map(row => row.mauPartial)).toEqual([null, null]);
  });
});

describe('pendingDaysBeforePartial', () => {
  it('lists yesterday when it is not rolled up yet', () => {
    expect(pendingDaysBeforePartial([day('d1', 10), day('d2', null), day('d3', 5, true)])).toEqual(['d2']);
  });

  it('is empty when the gap is longer than yesterday or today has no value', () => {
    expect(pendingDaysBeforePartial([day('d1', 10), day('d2', null), day('d3', null), day('d4', 5, true)])).toEqual([]);
    expect(pendingDaysBeforePartial([day('d1', 10), day('d2', null), day('d3', null, true)])).toEqual([]);
  });

  it('is empty when yesterday is rolled up, there is no partial day, or no day has data', () => {
    expect(pendingDaysBeforePartial([day('d1', 10), day('d2', 5, true)])).toEqual([]);
    expect(pendingDaysBeforePartial([day('d1', 10), day('d2', null)])).toEqual([]);
    expect(pendingDaysBeforePartial([day('d1', null), day('d2', 5, true)])).toEqual([]);
  });
});
