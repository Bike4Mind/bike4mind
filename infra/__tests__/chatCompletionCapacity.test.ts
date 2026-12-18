/**
 * @vitest-environment node
 *
 * Text-matched wiring: infra/chatCompletion.ts and infra/subscriberFanout.ts are SST programs and
 * do not load outside `sst`, so the call sites are read from source while the helper is imported
 * directly.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { chatCompletionCapacity, subscriberFanoutScaling } from '../chatCompletionCapacity';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
// Strip block comments so a commented-out entry cannot satisfy the assertions below.
const readInfra = (file: string) =>
  readFileSync(path.join(REPO_ROOT, 'infra', file), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');

const cut = (source: string, start: string, end: string) => {
  const from = source.indexOf(start);
  expect(from).toBeGreaterThanOrEqual(0);
  const to = source.indexOf(end, from);
  expect(to).toBeGreaterThan(from);
  return source.slice(from, to);
};

describe('chatCompletionCapacity', () => {
  it('puts preview stages on Fargate Spot', () => {
    expect(chatCompletionCapacity(true)).toBe('spot');
  });

  it('leaves non-preview stages on the regular Fargate default', () => {
    expect(chatCompletionCapacity(false)).toBeUndefined();
  });
});

describe('ChatCompletion service capacity', () => {
  it('takes its capacity from isPreviewStage', () => {
    const service = cut(readInfra('chatCompletion.ts'), "new sst.aws.Service('ChatCompletion'", '\n});');
    expect(service).toContain('capacity: chatCompletionCapacity(isPreviewStage),');
  });
});

describe('subscriberFanoutV2 service capacity', () => {
  it('takes its capacity from isPreviewStage', () => {
    const service = cut(readInfra('subscriberFanout.ts'), "new sst.aws.Service('subscriberFanoutV2'", '\n});');
    expect(service).toContain('capacity: chatCompletionCapacity(isPreviewStage),');
  });
});

describe('subscriberFanoutScaling', () => {
  it('pins previews to one task with CPU and memory target tracking off', () => {
    expect(subscriberFanoutScaling(true)).toEqual({
      min: 1,
      max: 1,
      cpuUtilization: false,
      memoryUtilization: false,
    });
  });

  it('leaves non-preview stages on the SST Service default', () => {
    expect(subscriberFanoutScaling(false)).toBeUndefined();
  });
});

describe('subscriberFanoutV2 service scaling', () => {
  it('takes its scaling from isPreviewStage', () => {
    const service = cut(readInfra('subscriberFanout.ts'), "new sst.aws.Service('subscriberFanoutV2'", '\n});');
    expect(service).toContain('scaling: subscriberFanoutScaling(isPreviewStage),');
  });
});
