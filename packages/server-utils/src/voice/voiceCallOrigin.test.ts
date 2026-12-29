import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Logger } from '@bike4mind/observability';

const { createOrUpdate, findByKey } = vi.hoisted(() => ({ createOrUpdate: vi.fn(), findByKey: vi.fn() }));
vi.mock('@bike4mind/database/models/infra/ops/CacheModel', () => ({ cacheRepository: { createOrUpdate, findByKey } }));

import { readVoiceCallOrigin, rememberVoiceCallOrigin } from './voiceCallOrigin';
import { REALTIME_VOICE_HOLD_SECONDS } from './voiceSessionLimits';

const logger = new Logger();

describe('voice call origin', () => {
  beforeEach(() => {
    vi.spyOn(logger, 'warn').mockImplementation(() => {});
    createOrUpdate.mockReset();
    findByKey.mockReset().mockResolvedValue(null);
  });

  it('reads back what the start of the call stored, for longer than the call can run', async () => {
    await rememberVoiceCallOrigin('s1', { client: 'desktop' }, logger);
    const [entry] = createOrUpdate.mock.calls[0];
    expect(entry.expiresAt.getTime()).toBeGreaterThan(Date.now() + REALTIME_VOICE_HOLD_SECONDS * 1000);

    findByKey.mockImplementation(async (key: string) => (key === entry.key ? entry : null));
    await expect(readVoiceCallOrigin('s1', logger)).resolves.toEqual({ client: 'desktop' });
    await expect(readVoiceCallOrigin('s2', logger)).resolves.toEqual({});
  });

  it('answers empty for an entry it does not recognise', async () => {
    findByKey.mockResolvedValue({ result: { client: 'toaster' } });
    await expect(readVoiceCallOrigin('s1', logger)).resolves.toEqual({});
  });

  it('never throws when the store is unavailable', async () => {
    createOrUpdate.mockRejectedValue(new Error('db down'));
    findByKey.mockRejectedValue(new Error('db down'));
    await expect(rememberVoiceCallOrigin('s1', { client: 'web' }, logger)).resolves.toBeUndefined();
    await expect(readVoiceCallOrigin('s1', logger)).resolves.toEqual({});
  });
});
