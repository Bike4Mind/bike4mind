import { describe, it, expect, beforeEach, vi } from 'vitest';
import React from 'react';
import { render, act } from '@testing-library/react';
import { IUserDocument } from '@bike4mind/common';
import { useAccessToken } from '@client/app/hooks/useAccessToken';
import { UserProvider, useUser } from './UserContext';

type PushCallback = (type: string, data: IUserDocument) => void;

const h = vi.hoisted(() => ({ callbacks: [] as unknown[] }));

vi.mock('../utils/react-query', () => ({
  useSubscribeCollection: (_collection: string, _query: unknown, callback: unknown) => {
    h.callbacks.push(callback);
  },
}));
vi.mock('../components/ExpiredSession', () => ({ default: () => null }));
vi.mock('@client/app/hooks/data/user', () => ({
  useGetIdentify: () => ({ isSuccess: false, isError: false, data: undefined, error: undefined }),
  useReturnTokenValidation: vi.fn(),
}));
vi.mock('@client/app/contexts/ApiContext', () => ({
  api: { get: vi.fn() },
  isPublicPath: () => false,
  getAxiosErrorStatus: () => undefined,
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

const token = (tokenVersion: number) => {
  const b64url = (obj: unknown) =>
    Buffer.from(JSON.stringify(obj)).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return `${b64url({ alg: 'HS256', typ: 'JWT' })}.${b64url({ tokenVersion })}.sig`;
};
const user = (tokenVersion: number) => ({ id: 'u1', name: 'Test User', tokenVersion }) as unknown as IUserDocument;
const latestCallback = () => h.callbacks[h.callbacks.length - 1] as PushCallback;

describe('UserProvider users subscription across a token refresh', () => {
  beforeEach(() => {
    h.callbacks.length = 0;
    useUser.setState({ currentUser: user(0) });
    useAccessToken.setState({ accessToken: token(0), mfaPending: false, expired: false });
  });

  it('keeps the push callback identity, so the users subscription is not torn down and re-sent', () => {
    const rendered = render(<UserProvider>{null}</UserProvider>);
    const before = latestCallback();

    act(() => {
      useAccessToken.setState({ accessToken: token(0) + 'refreshed' });
    });
    rendered.rerender(<UserProvider>{null}</UserProvider>);

    expect(latestCallback()).toBe(before);
  });

  it('checks a push against the token current at push time, not the one the callback was created with', () => {
    const markSessionRevoked = vi.fn();
    useAccessToken.setState({ markSessionRevoked });
    render(<UserProvider>{null}</UserProvider>);
    const createdWithVersion0 = latestCallback();

    // A refresh after a tokenVersion bump carries the new version, so the matching push is not a revocation.
    act(() => {
      useAccessToken.setState({ accessToken: token(2) });
    });
    act(() => {
      createdWithVersion0('update', user(2));
    });

    expect(markSessionRevoked).not.toHaveBeenCalled();
  });
});
