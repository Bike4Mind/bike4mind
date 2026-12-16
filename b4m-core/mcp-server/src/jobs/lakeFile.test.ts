import { describe, expect, it } from 'vitest';
import { json, makeCtx, mockTransport } from '../testUtils';
import { confirmationJob } from './confirmation';
import { lakeFileJob, lakeFileStatus } from './lakeFile';
import { parseJob } from './registry';
import { StopRefusedError } from './types';

const LAKE = '65a0000000000000000000aa';
const FILE = '65a0000000000000000000bb';
const ID = `${LAKE}.${FILE}`;
const signal = new AbortController().signal;
const answering = (status: number, body?: unknown) =>
  makeCtx({ transport: mockTransport(async () => json(status, body)) });

describe('lake_file', () => {
  it('is parsed from its job id', () => {
    expect(parseJob(`lake_file:${ID}`)).toMatchObject({ kind: lakeFileJob, id: ID });
    expect(typeof parseJob(`lake_file:${LAKE}`)).toBe('string');
  });

  it.each([
    ['ready', 'done'],
    ['failed', 'failed'],
    ['indexing', 'pending'],
    ['paused', 'pending'],
    ['not_ingested', 'pending'],
  ])('maps %s to %s', (ingestion_status, state) => {
    expect(lakeFileStatus({ lake_id: LAKE, file_id: FILE, ingestion_status }).state).toBe(state);
  });

  it('notes a file with no passages yet', () => {
    expect(lakeFileStatus({ ingestion_status: 'not_ingested' }).result).toMatchObject({
      note: expect.stringMatching(/no passages/),
    });
  });

  it('notes that a paused file needs reprocessing to move on', () => {
    expect(lakeFileStatus({ ingestion_status: 'paused' }).result).toMatchObject({
      note: expect.stringMatching(/does not resume on its own. Reprocess the file/),
    });
    expect(lakeFileStatus({ ingestion_status: 'indexing' }).result).not.toHaveProperty('note');
  });

  it('polls the member under its lake, and a 404 is missing', async () => {
    const ctx = answering(200, { lake_id: LAKE, file_id: FILE, ingestion_status: 'ready', chunk_count: 2 });
    expect(await lakeFileJob.poll(ID, ctx, signal)).toMatchObject({ state: 'done', result: { chunk_count: 2 } });
    expect(ctx.transport.call).toHaveBeenCalledWith('getDataLakeFile', { params: { id: LAKE, file_id: FILE }, signal });
    expect(await lakeFileJob.poll(ID, answering(404), signal)).toMatchObject({ state: 'failed', missing: true });
    await expect(lakeFileJob.poll(ID, answering(503), signal)).rejects.toThrow(/503/);
  });

  it('cannot be stopped', async () => {
    await expect(lakeFileJob.stop(ID, makeCtx(), signal)).rejects.toBeInstanceOf(StopRefusedError);
  });

  it('is the next job of an approved lake-add confirmation', async () => {
    const ctx = answering(200, {
      id: 'c1',
      status: 'approved',
      operation: 'addDataLakeFile',
      result: { lake_id: LAKE, file_id: FILE, file_count: 1, total_size_bytes: 4 },
    });
    expect(await confirmationJob.poll('c1', ctx, signal)).toMatchObject({
      state: 'done',
      result: { next_job: `lake_file:${ID}` },
    });
  });
});
