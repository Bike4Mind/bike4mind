import { describe, expect, it, vi } from 'vitest';
import { ForbiddenError, ORG_MODEL_NOT_ALLOWED_ERROR_CODE } from '@bike4mind/common';
import { createModelAdmission } from '../../../modelAdmission';
import { describeProductionError } from './shared';

const logger = () => ({ warn: vi.fn(), error: vi.fn() });

describe('describeProductionError model access refusals', () => {
  it('logs a configuration refusal at warn and returns its text', async () => {
    const admission = createModelAdmission({
      user: { isAdmin: false, tags: [] },
      configs: [{ id: 'm1', enabled: true, allowedTags: ['beta'] } as never],
    });
    const error = await admission.assert('m1').then(
      () => undefined,
      (caught: unknown) => caught
    );
    const log = logger();
    expect(describeProductionError(error, log, 'production_generate_shot')).toBe(
      'Error: Model "m1" is not accessible and no fallback available'
    );
    expect(log.warn).toHaveBeenCalledOnce();
    expect(log.error).not.toHaveBeenCalled();
  });

  it('logs an organization policy refusal at warn', () => {
    const log = logger();
    const error = new ForbiddenError('Model "m1" is not allowed by your organization', {
      errorCode: ORG_MODEL_NOT_ALLOWED_ERROR_CODE,
    });
    expect(describeProductionError(error, log, 'production_generate_shot')).toContain(
      'not allowed by your organization'
    );
    expect(log.warn).toHaveBeenCalledOnce();
    expect(log.error).not.toHaveBeenCalled();
  });

  it('still logs an unknown error at error', () => {
    const log = logger();
    expect(describeProductionError(new Error('boom'), log, 'production_generate_shot')).toContain('boom');
    expect(log.error).toHaveBeenCalledOnce();
    expect(log.warn).not.toHaveBeenCalled();
  });

  it('does not treat an unrelated ForbiddenError as a model refusal', () => {
    const log = logger();
    describeProductionError(new ForbiddenError('nope'), log, 'production_generate_shot');
    expect(log.error).toHaveBeenCalledOnce();
  });
});
