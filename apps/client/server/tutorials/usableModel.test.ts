// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';

const listCallerImageModels = vi.hoisted(() => vi.fn());
vi.mock('@server/utils/callerImageModels', () => ({ listCallerImageModels }));

import { tutorialUsableModel } from './usableModel';

const makeReq = () => ({ user: { id: 'u1' }, logger: { log: vi.fn(), warn: vi.fn() } }) as never;
const checkFor = (req: never, action: 'modules' | 'start' | 'resume') => {
  const check = tutorialUsableModel(req, action);
  if (check === 'unchecked') throw new Error('expected a check');
  return check;
};

beforeEach(() => {
  listCallerImageModels.mockReset();
});

describe('tutorialUsableModel', () => {
  it("answers image from the caller's usable image models on the entry actions", async () => {
    const req = makeReq();
    listCallerImageModels.mockResolvedValueOnce([{ id: 'some-model' }]);
    await expect(checkFor(req, 'modules')('image')).resolves.toBe(true);
    listCallerImageModels.mockResolvedValueOnce([]);
    await expect(checkFor(req, 'start')('image')).resolves.toBe(false);
    listCallerImageModels.mockResolvedValueOnce([{ id: 'some-model' }]);
    await expect(checkFor(req, 'resume')('image')).resolves.toBe(true);
  });

  it.each(['progress', 'sheet', 'advance', 'position'] as const)('leaves %s unchecked, reading nothing', action => {
    expect(tutorialUsableModel(makeReq(), action)).toBe('unchecked');
    expect(listCallerImageModels).not.toHaveBeenCalled();
  });

  it('reads the model list once per request however many tutorials ask', async () => {
    listCallerImageModels.mockResolvedValue([{ id: 'some-model' }]);
    const check = checkFor(makeReq(), 'modules');
    await Promise.all([check('image'), check('image'), check('image')]);
    expect(listCallerImageModels).toHaveBeenCalledTimes(1);
  });

  it('hides the tutorial and logs, rather than throwing, when the lookup fails', async () => {
    const req = makeReq();
    listCallerImageModels.mockRejectedValue(new Error('model list down'));
    await expect(checkFor(req, 'modules')('image')).resolves.toBe(false);
    expect((req as { logger: { warn: ReturnType<typeof vi.fn> } }).logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('hiding it'),
      expect.objectContaining({ kind: 'image' })
    );
  });
});
