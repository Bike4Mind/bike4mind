import { describe, expect, it, vi } from 'vitest';
import { findDetectionAccountActivity, type DetectionAccountActivityDeps } from './detectionAccountActivity';

const deps = (overrides: Partial<DetectionAccountActivityDeps> = {}): DetectionAccountActivityDeps => ({
  lastApiKeyUseByUserIds: vi.fn().mockResolvedValue({}),
  signupGrantReceivedByIds: vi.fn().mockResolvedValue({}),
  ...overrides,
});

describe('findDetectionAccountActivity', () => {
  it('joins key use and grant per account, reading each distinct id once', async () => {
    const keyUse = new Date('2026-12-15T11:56:00Z');
    const d = deps({
      lastApiKeyUseByUserIds: vi.fn().mockResolvedValue({ user: keyUse }),
      signupGrantReceivedByIds: vi.fn().mockResolvedValue({ user: true, idle: false }),
    });

    const activity = await findDetectionAccountActivity(['user', 'idle', 'user'], d);

    expect(activity).toEqual([
      { userId: 'user', lastApiKeyUseAt: keyUse, receivedSignupGrant: true },
      { userId: 'idle', lastApiKeyUseAt: null, receivedSignupGrant: false },
    ]);
    expect(d.lastApiKeyUseByUserIds).toHaveBeenCalledWith(['user', 'idle']);
    expect(d.signupGrantReceivedByIds).toHaveBeenCalledWith(['user', 'idle']);
  });

  it('reports an unknown grant as null, for accounts that predate staged grants', async () => {
    const [activity] = await findDetectionAccountActivity(['legacy'], deps());

    expect(activity.receivedSignupGrant).toBeNull();
  });

  it('reads nothing for no accounts', async () => {
    const d = deps();

    expect(await findDetectionAccountActivity([], d)).toEqual([]);
    expect(d.lastApiKeyUseByUserIds).not.toHaveBeenCalled();
  });
});
