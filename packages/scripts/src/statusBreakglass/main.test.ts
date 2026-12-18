import { afterEach, describe, expect, it, vi } from 'vitest';
import { EXIT_INVALID } from './commands';
import { main } from './main';

const env = {
  STATUS_SNAPSHOT_BUCKET: 'snapshot',
  STATUS_PRIVATE_BUCKET: 'private',
  STATUS_SNAPSHOT_REGION: 'us-east-1',
};

describe('status:breakglass main exit codes', () => {
  afterEach(() => vi.restoreAllMocks());

  it('rejects a missing or unknown command as invalid usage', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(main([], env)).resolves.toBe(EXIT_INVALID);
    await expect(main(['delete'], env)).resolves.toBe(EXIT_INVALID);
    expect(error).toHaveBeenCalledWith(expect.stringContaining('Usage: status:breakglass'));
  });

  it.each(['STATUS_SNAPSHOT_BUCKET', 'STATUS_PRIVATE_BUCKET', 'STATUS_SNAPSHOT_REGION'])(
    'rejects a missing %s as invalid usage',
    async name => {
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      await expect(main(['check'], { ...env, [name]: undefined })).resolves.toBe(EXIT_INVALID);
      expect(error).toHaveBeenCalledWith(expect.stringContaining('Set STATUS_SNAPSHOT_BUCKET'));
    }
  );

  it('rejects post without a body as invalid usage', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(main(['post', '--kind', 'incident'], env)).resolves.toBe(EXIT_INVALID);
    expect(error).toHaveBeenCalledWith('post needs --body');
  });
});
