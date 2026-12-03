import { describe, it, expect } from 'vitest';
import {
  isMonitoredStage,
  isPreviewStageName,
  PREVIEW_INVENTORY_STAGES,
  PRODUCTION_STAGES,
  SCHEDULED_JOB_STAGES,
  STATUS_SITE_STAGES,
  STRICT_PREVIEW_STAGE_PATTERN,
} from '../stageGating.js';

const MONITORED = ['dev', 'production'] as const;

describe('isMonitoredStage', () => {
  it('returns true when stage is in monitoredStages', () => {
    expect(isMonitoredStage('dev', MONITORED)).toBe(true);
    expect(isMonitoredStage('production', MONITORED)).toBe(true);
  });

  it('returns false when stage is NOT in monitoredStages', () => {
    expect(isMonitoredStage('pr-42', MONITORED)).toBe(false);
    expect(isMonitoredStage('staging', MONITORED)).toBe(false);
  });

  it('returns true when envOverride is "true" regardless of stage', () => {
    expect(isMonitoredStage('pr-42', MONITORED, 'true')).toBe(true);
    expect(isMonitoredStage('local', [], 'true')).toBe(true);
  });

  it('returns true when envOverride is "true" and stage is already in monitored list', () => {
    expect(isMonitoredStage('dev', MONITORED, 'true')).toBe(true);
  });

  it('returns false when monitoredStages is empty and no override', () => {
    expect(isMonitoredStage('dev', [])).toBe(false);
  });

  it('returns false when monitoredStages is undefined and no override', () => {
    expect(isMonitoredStage('dev', undefined)).toBe(false);
  });
});

describe('stage rosters', () => {
  it('runs scheduled jobs on the production stages only', () => {
    expect([...SCHEDULED_JOB_STAGES]).toEqual(['production', 'dev']);
    expect(SCHEDULED_JOB_STAGES.every(stage => PRODUCTION_STAGES.includes(stage))).toBe(true);
  });

  it('allows a status site on production only', () => {
    expect([...STATUS_SITE_STAGES]).toEqual(['production']);
  });

  it('keeps the preview inventory on dev only', () => {
    expect([...PREVIEW_INVENTORY_STAGES]).toEqual(['dev']);
  });
});

describe('isPreviewStageName', () => {
  it.each(['pr1', 'pr9330', 'pr007', 'pr-demo-123', 'pr-a-1'])('accepts %s', s =>
    expect(isPreviewStageName(s)).toBe(true)
  );
  it.each([
    'production',
    'dev',
    'shared-dev',
    'jude',
    'prod1',
    'preview2',
    'pr',
    'pr-1',
    'pr--1',
    'pr-demo-',
    'pr-Demo-1',
    'pr-de1mo-1',
    'xpr-demo-1',
    'pr-demo-1-extra',
    'pr12a',
    '',
    undefined,
    null,
  ])('rejects %s', s => expect(isPreviewStageName(s as string)).toBe(false));
});

describe('STRICT_PREVIEW_STAGE_PATTERN', () => {
  it.each(['pr1', 'pr9330', 'pr-demo-123'])('accepts %s', s => expect(STRICT_PREVIEW_STAGE_PATTERN.test(s)).toBe(true));
  it.each(['pr0', 'pr007', 'pr-demo-0', 'pr-demo-01', 'prod1'])('rejects %s', s =>
    expect(STRICT_PREVIEW_STAGE_PATTERN.test(s)).toBe(false)
  );
});
