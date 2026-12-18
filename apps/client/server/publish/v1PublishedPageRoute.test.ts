import { describe, expect, it } from 'vitest';
import { HTTPError } from '@bike4mind/server-utils/utils/errors';
import {
  BILLING_ORGANIZATION_UNAVAILABLE_ERROR_CODE,
  EXTERNAL_SHARING_BLOCKED_ERROR_CODE,
  PUBLIC_SHARING_BLOCKED_ERROR_CODE,
  SLUG_OWNED_BY_OTHER,
} from '@bike4mind/common';
import { declaredStatuses } from './v1PublishedPageRoute';

describe('declaredStatuses', () => {
  const withNotFound = declaredStatuses([404, 422]);
  const withoutNotFound = declaredStatuses([422]);

  it.each([PUBLIC_SHARING_BLOCKED_ERROR_CODE, EXTERNAL_SHARING_BLOCKED_ERROR_CODE])(
    'keeps a %s policy refusal at 403 whatever the route declares',
    errorCode => {
      const error = new HTTPError(403, 'blocked', { errorCode });
      expect(withNotFound(error)).toBeUndefined();
      expect(withoutNotFound(error)).toBeUndefined();
    }
  );

  it('keeps a stale billing organization at 400 instead of the validation 422', () => {
    const error = new HTTPError(400, 'Re-mint the key.', { errorCode: BILLING_ORGANIZATION_UNAVAILABLE_ERROR_CODE });
    expect(withNotFound(error)).toBeUndefined();
  });

  it('still hides other 403s as not found or 422, and maps validation 400 to 422', () => {
    expect(withNotFound(new HTTPError(403, 'nope'))).toBe(404);
    expect(withoutNotFound(new HTTPError(403, 'nope'))).toBe(422);
    expect(withNotFound(new HTTPError(400, 'bad'))).toBe(422);
    expect(withNotFound(new HTTPError(403, 'taken', { errorCode: SLUG_OWNED_BY_OTHER }))).toBe(409);
  });
});
