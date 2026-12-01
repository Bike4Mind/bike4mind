// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';

const listCallerImageModels = vi.hoisted(() => vi.fn());
vi.mock('@server/utils/callerImageModels', () => ({ listCallerImageModels }));

import { tutorialUsableModel } from './usableModel';

const req = { user: { id: 'u1' }, logger: { log: vi.fn() } } as never;

describe('tutorialUsableModel', () => {
  it("answers image from the caller's usable image models", async () => {
    listCallerImageModels.mockResolvedValueOnce([{ id: 'some-model' }]);
    await expect(tutorialUsableModel(req)('image')).resolves.toBe(true);
    expect(listCallerImageModels).toHaveBeenCalledWith(
      (req as { user: unknown }).user,
      (req as { logger: unknown }).logger
    );
    listCallerImageModels.mockResolvedValueOnce([]);
    await expect(tutorialUsableModel(req)('image')).resolves.toBe(false);
  });
});
