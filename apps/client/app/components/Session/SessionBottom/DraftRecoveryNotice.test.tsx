// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { useChatInput } from '@client/app/hooks/useChatInput';
import { LEGACY_DRAFT_QUARANTINE_PREFIX } from '@client/app/utils/legacyDraftRecovery';
import { resetSignedInUserIdForTests, setSignedInUserId } from '@client/app/utils/identityScopedStorage';
import DraftRecoveryNotice from './DraftRecoveryNotice';

beforeEach(() => {
  localStorage.clear();
  resetSignedInUserIdForTests();
  useChatInput.setState({ drafts: {}, draftsOwnerId: null, draftRecoveryError: null });
});
afterEach(() => {
  vi.restoreAllMocks();
});

it('offers an actual retry without showing or assigning unknown drafts', () => {
  useChatInput.setState({ drafts: { old: 'private legacy text' }, draftsOwnerId: null });
  const original = Storage.prototype.setItem;
  const failure = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (key, value) {
    if (key.startsWith(LEGACY_DRAFT_QUARANTINE_PREFIX)) throw new DOMException('Storage full', 'QuotaExceededError');
    return original.call(this, key, value);
  });
  setSignedInUserId('user-a');
  render(<DraftRecoveryNotice />);
  expect(screen.getByRole('alert')).not.toHaveTextContent('private legacy text');
  expect(screen.getByRole('button', { name: 'Retry draft recovery' })).toBeInTheDocument();
  failure.mockRestore();
  fireEvent.click(screen.getByRole('button', { name: 'Retry draft recovery' }));
  expect(screen.queryByRole('alert')).toBeNull();
  expect(Object.keys(localStorage).some(key => key.startsWith(LEGACY_DRAFT_QUARANTINE_PREFIX))).toBe(true);
  expect(useChatInput.getState().getDraft('old')).toBe('');
  useChatInput.getState().setDraft('new', 'current account text');
  expect(useChatInput.getState().getDraft('new')).toBe('current account text');
});
