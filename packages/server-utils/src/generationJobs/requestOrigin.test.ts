import { describe, expect, it, vi } from 'vitest';
import type { GenerationJobCreateInput, IGenerationJobRepository } from '@bike4mind/common';
import { requestOrigin, withJobOrigin } from './requestOrigin';

describe('requestOrigin', () => {
  it.each([
    ['web', {}, {}],
    ['desktop', { 'user-agent': 'b4m-desktop/1.2.3' }, {}],
    ['cli', { 'user-agent': 'b4m-cli/1.2.3' }, {}],
    ['api', {}, { apiKeyInfo: { keyId: 'k1' } }],
    ['api', {}, { user: { id: 'u1', oauthGrant: {} } }],
  ])('reads %s from the request', (client, headers, over) => {
    expect(requestOrigin({ user: { id: 'u1' }, headers, ...over })).toStrictEqual({ client });
  });

  it('marks an impersonated session', () => {
    expect(requestOrigin({ user: { id: 'u1', impersonatedBy: 'admin' }, headers: {} })).toStrictEqual({
      client: 'web',
      impersonated: true,
    });
  });
});

describe('withJobOrigin', () => {
  class Repository {
    private found = 'job';
    createJob = vi.fn();
    async findById() {
      return this.found;
    }
  }

  it('stores the origin on created jobs and leaves the other methods working', async () => {
    const base = new Repository();
    const repository = withJobOrigin(base as unknown as IGenerationJobRepository, {
      client: 'desktop',
      impersonated: true,
    });
    await repository.createJob({ requestedBy: 'u1' } as GenerationJobCreateInput);
    expect(base.createJob).toHaveBeenCalledExactlyOnceWith({
      requestedBy: 'u1',
      client: 'desktop',
      impersonated: true,
    });
    await expect(repository.findById('x')).resolves.toBe('job');
  });

  it('stores the not-counted mark without marking the job impersonated', async () => {
    const base = new Repository();
    await withJobOrigin(base as unknown as IGenerationJobRepository, { notCounted: true }).createJob({
      requestedBy: 'u1',
    } as GenerationJobCreateInput);
    expect(base.createJob.mock.calls[0][0]).toStrictEqual({ requestedBy: 'u1', notCounted: true });
  });
});
