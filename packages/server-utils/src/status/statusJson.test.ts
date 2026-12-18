import { describe, expect, it } from 'vitest';
import { PublicStatusJsonSchema, type DisplayState } from '@bike4mind/common/status';
import { PAGE, projectionInput, runtimeOf } from './__fixtures__/projectionInput';
import { buildSnapshot, buildStatusJson as reExported } from './snapshot';
import { buildStatusJson } from './statusJson';

const summaryFor = (state: DisplayState) =>
  buildSnapshot(projectionInput({ components: [runtimeOf('web-app', state)] }), [], PAGE).projected.summary;

describe('buildStatusJson', () => {
  it('has the Statuspage-compatible subset shape and nothing else', () => {
    const json = buildStatusJson(summaryFor('partial_outage'), PAGE.statusPageUrl);
    expect(Object.keys(json)).toEqual(['page', 'status']);
    expect(Object.keys(json.page)).toEqual(['name', 'url', 'updated_at']);
    expect(Object.keys(json.status)).toEqual(['indicator', 'description']);
    expect(PublicStatusJsonSchema.safeParse(json).success).toBe(true);
  });

  it('stays within its 2 KB budget', () => {
    expect(JSON.stringify(buildStatusJson(summaryFor('major_outage'), PAGE.statusPageUrl)).length).toBeLessThan(2048);
  });

  it('is the one implementation the snapshot publishes', () => {
    expect(reExported).toBe(buildStatusJson);
  });
});
