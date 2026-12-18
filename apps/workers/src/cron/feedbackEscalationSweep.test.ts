import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ connectDB: vi.fn(), run: vi.fn() }));

vi.mock('@bike4mind/database', () => ({ connectDB: h.connectDB }));
vi.mock('@bike4mind/observability', () => ({ Logger: { info: vi.fn() } }));
vi.mock('@bike4mind/server-utils/utils/feedbackOwnerRouting', () => ({ runFeedbackEscalationSweep: h.run }));
vi.mock('@bike4mind/server-utils/utils/config', () => ({ Config: { MONGODB_URI: 'mongodb://host/%STAGE%' } }));
vi.mock('sst', () => ({ Resource: { App: { stage: 'test' } } }));

import { handler } from './feedbackEscalationSweep';

beforeEach(() => vi.clearAllMocks());

describe('feedbackEscalationSweep handler', () => {
  it('connects to the stage database and runs the sweep', async () => {
    h.run.mockResolvedValue({ assigned: 1, escalated: 2 });
    await expect(handler()).resolves.toEqual({ assigned: 1, escalated: 2 });
    expect(h.connectDB.mock.calls[0][0]).toBe('mongodb://host/test');
  });

  it('throws when the sweep fails, so the run dead-letters', async () => {
    h.run.mockRejectedValue(new Error('db down'));
    await expect(handler()).rejects.toThrow('db down');
  });
});
