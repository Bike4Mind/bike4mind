import { beforeEach, describe, expect, it, vi } from 'vitest';

const settings = vi.hoisted(() => ({}) as Record<string, unknown>);
const db = vi.hoisted(() => ({ spent: 0, userCap: undefined as number | undefined }));
vi.mock('@bike4mind/database', () => ({
  adminSettingsRepository: { getSettingsValue: async (key: string) => settings[key] },
  userRepository: { findById: async () => ({ loopsDailyCredits: db.userCap }) },
  agentExecutionRepository: { sumLoopCreditsForUser: async () => db.spent },
}));
vi.mock('@bike4mind/llm-adapters', () => ({}));
vi.mock('@bike4mind/services', () => ({}));

const { laneCreditCap, loopLaneLimits, userLoopsBudgetHolds } = await import('./loopBudget');

describe('laneCreditCap', () => {
  it('splits the admitted cap evenly across the lanes left', () => {
    expect(laneCreditCap(9, 3, 0.5)).toBe(3);
    expect(laneCreditCap(9, 1, 0.5)).toBe(9);
    expect(laneCreditCap(9, 0, 0.5)).toBe(9);
  });

  it('splits over only as many lanes as the cap covers iterations', () => {
    expect(laneCreditCap(1, 3, 0.5)).toBe(0.5);
    expect(laneCreditCap(0.7, 3, 0.5)).toBe(0.7);
  });

  it('refuses a cap under one iteration, and passes no cap through', () => {
    expect(laneCreditCap(0.4, 3, 0.5)).toBe('too_small');
    expect(laneCreditCap(undefined, 3, 0.5)).toBeUndefined();
  });
});

describe('loopLaneLimits', () => {
  beforeEach(() => {
    for (const key of Object.keys(settings)) delete settings[key];
  });

  it('defaults to 4 server-wide and 2 per user', async () => {
    expect(await loopLaneLimits()).toEqual({ maxActiveRuns: 4, lanesPerUser: 2 });
  });

  it('clamps stored values to the executor slots and to one chat slot free', async () => {
    Object.assign(settings, { LoopsMaxActiveRuns: 50, LoopsCloudLanesPerUser: 9 });
    expect(await loopLaneLimits()).toEqual({ maxActiveRuns: 10, lanesPerUser: 2 });
    Object.assign(settings, { LoopsMaxActiveRuns: 0, LoopsCloudLanesPerUser: 1.7 });
    expect(await loopLaneLimits()).toEqual({ maxActiveRuns: 1, lanesPerUser: 1 });
  });
});

describe('userLoopsBudgetHolds', () => {
  const NOW = new Date('2026-10-29T12:00:00Z');
  beforeEach(() => {
    for (const key of Object.keys(settings)) delete settings[key];
    db.spent = 0;
    db.userCap = undefined;
  });

  it('holds with no all-loops cap set', async () => {
    db.spent = 1000;
    expect(await userLoopsBudgetHolds('user-1', NOW, 1)).toBe(true);
  });

  it('holds while the reservations fit the cap, tolerating drift under one iteration', async () => {
    db.userCap = 50;
    db.spent = 50;
    expect(await userLoopsBudgetHolds('user-1', NOW, 0)).toBe(true);
    db.spent = 50.5;
    expect(await userLoopsBudgetHolds('user-1', NOW, 1)).toBe(true);
  });

  it('refuses once a concurrent reservation takes the cap over by an iteration or more', async () => {
    settings.LoopsDailyCreditsPerUser = 40;
    db.userCap = 50;
    db.spent = 41;
    expect(await userLoopsBudgetHolds('user-1', NOW, 1)).toBe(false);
    expect(await userLoopsBudgetHolds('user-1', NOW, 0)).toBe(false);
  });
});
