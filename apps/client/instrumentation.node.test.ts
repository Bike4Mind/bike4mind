// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';

const { registerProcessErrorHandlers, warnIfPlaintextSecretsOptOut } = vi.hoisted(() => ({
  warnIfPlaintextSecretsOptOut: vi.fn(),
  registerProcessErrorHandlers: vi.fn(),
}));
vi.mock('@bike4mind/utils/lambdaErrorHandler', () => ({ registerProcessErrorHandlers }));
vi.mock('@bike4mind/server-utils/security/plaintextSecretsOptOut', () => ({ warnIfPlaintextSecretsOptOut }));

import { register } from './instrumentation.node';

describe('instrumentation.node register', () => {
  afterEach(() => {
    vi.resetAllMocks();
  });

  it('registers the process error handlers', () => {
    register();

    expect(registerProcessErrorHandlers).toHaveBeenCalledWith(undefined, 'NextServer');
  });

  it('logs the plaintext secrets opt-out warning at boot', () => {
    register();

    expect(warnIfPlaintextSecretsOptOut).toHaveBeenCalledOnce();
  });
});
