import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import UsernameText, { getUserDisplayLabel } from './UsernameText';

type UserQueryStub = { data?: Record<string, unknown>; isFetching: boolean };

const useGetUserMock = vi.fn<(id: string) => UserQueryStub>();

vi.mock('@client/app/hooks/data/user', () => ({
  useGetUser: (id: string) => useGetUserMock(id),
}));

const ChipParent = ({ children }: { children?: React.ReactNode }) => (
  <span data-testid="share-modal-recipient-chip">{children}</span>
);

describe('getUserDisplayLabel', () => {
  it('prefers email when asked and it is present', () => {
    expect(getUserDisplayLabel({ email: 'b@example.com', username: 'bee', name: 'Bee' }, true)).toBe('b@example.com');
  });

  it('falls back to username then name when email is absent (public profile)', () => {
    expect(getUserDisplayLabel({ username: 'bee', name: 'Bee' }, true)).toBe('bee');
    expect(getUserDisplayLabel({ username: '  ', name: 'Bee' }, true)).toBe('Bee');
  });

  it('prefers username by default', () => {
    expect(getUserDisplayLabel({ email: 'b@example.com', username: 'bee' })).toBe('bee');
  });

  it('returns undefined when nothing identifies the user', () => {
    expect(getUserDisplayLabel(undefined, true)).toBeUndefined();
    expect(getUserDisplayLabel({}, true)).toBeUndefined();
  });
});

describe('UsernameText', () => {
  beforeEach(() => {
    useGetUserMock.mockReset();
  });

  it('labels a share recipient from the public profile when email is withheld', () => {
    useGetUserMock.mockReturnValue({ data: { id: 'u2', username: 'recipient-b', name: 'Bee' }, isFetching: false });

    render(<UsernameText id="u2" parent={ChipParent} useEmail fallbackLabel="Unknown user" />);

    expect(screen.getByTestId('share-modal-recipient-chip')).toHaveTextContent('recipient-b');
  });

  it('shows the email when the viewer may see it', () => {
    useGetUserMock.mockReturnValue({
      data: { id: 'u2', email: 'b@example.com', username: 'recipient-b' },
      isFetching: false,
    });

    render(<UsernameText id="u2" parent={ChipParent} useEmail fallbackLabel="Unknown user" />);

    expect(screen.getByTestId('share-modal-recipient-chip')).toHaveTextContent('b@example.com');
  });

  it('shows the fallback label when the user cannot be loaded', () => {
    useGetUserMock.mockReturnValue({ data: undefined, isFetching: false });

    render(<UsernameText id="gone" parent={ChipParent} useEmail fallbackLabel="Unknown user" />);

    expect(screen.getByTestId('share-modal-recipient-chip')).toHaveTextContent('Unknown user');
  });

  it('renders nothing without a fallback label, as before', () => {
    useGetUserMock.mockReturnValue({ data: undefined, isFetching: false });

    render(<UsernameText id="gone" parent={ChipParent} />);

    expect(screen.getByTestId('share-modal-recipient-chip')).toBeEmptyDOMElement();
  });
});
