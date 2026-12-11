import { describe, expect, it, vi } from 'vitest';
import {
  STATUS_PRODUCT_SECRET_PREFIX,
  createTokenResolver,
  productTokenEnvName,
  type SecretReader,
} from './productCredentials';

describe('createTokenResolver', () => {
  it('reads each ref once under the fixed prefix and trims the value', async () => {
    const read = vi.fn<SecretReader>(async () => '  detail-token\n');
    const resolve = createTokenResolver({}, read);
    await expect(resolve('acme')).resolves.toBe('detail-token');
    await expect(resolve('acme')).resolves.toBe('detail-token');
    expect(read).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledWith(`${STATUS_PRODUCT_SECRET_PREFIX}acme`);
  });

  it('keeps a ref with path segments under the prefix', async () => {
    const read = vi.fn<SecretReader>(async () => 'x');
    await createTokenResolver({}, read)('../other/name');
    expect(read).toHaveBeenCalledWith(`${STATUS_PRODUCT_SECRET_PREFIX}../other/name`);
    expect(read.mock.calls[0][0].startsWith(STATUS_PRODUCT_SECRET_PREFIX)).toBe(true);
  });

  it('resolves a blank or missing secret to null', async () => {
    await expect(createTokenResolver({}, async () => '   ')('acme')).resolves.toBeNull();
    await expect(createTokenResolver({}, async () => undefined)('acme')).resolves.toBeNull();
  });

  it('rejects with the reader error so the caller can record its name', async () => {
    const error = Object.assign(new Error('denied'), { name: 'AccessDeniedException' });
    await expect(createTokenResolver({}, async () => Promise.reject(error))('acme')).rejects.toMatchObject({
      name: 'AccessDeniedException',
    });
  });

  it('reads the token from the environment on self-host and never calls the secret store', async () => {
    const read = vi.fn<SecretReader>();
    const resolve = createTokenResolver(
      { B4M_SELF_HOST: 'true', STATUS_PRODUCT_TOKEN_ACME_PROD_V1: ' env-token ' },
      read
    );
    await expect(resolve('acme-prod.v1')).resolves.toBe('env-token');
    await expect(resolve('other')).resolves.toBeNull();
    expect(read).not.toHaveBeenCalled();
  });

  it('names the self-host variable from the uppercased ref', () => {
    expect(productTokenEnvName('acme/prod.v1')).toBe('STATUS_PRODUCT_TOKEN_ACME_PROD_V1');
  });
});
