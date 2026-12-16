import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import { render } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TextSizeSync } from './TextSizeSync';

const SettingsContext = createContext({ settings: { textSize: 100 }, isHydrated: false });
const applyTextSize = vi.hoisted(() => vi.fn());
vi.mock('@client/app/contexts/UserSettingsContext', () => ({ useUserSettings: () => useContext(SettingsContext) }));
vi.mock('@client/app/utils/textSize', () => ({ applyTextSize }));

/** Merges the account's preferences in an effect after hydration, as UserSettingsProvider does. */
function Provider({ isHydrated, saved, children }: { isHydrated: boolean; saved: number; children: ReactNode }) {
  const [textSize, setTextSize] = useState(100);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (isHydrated) setTextSize(saved);
  }, [isHydrated, saved]);
  return <SettingsContext.Provider value={{ settings: { textSize }, isHydrated }}>{children}</SettingsContext.Provider>;
}

describe('TextSizeSync', () => {
  beforeEach(() => applyTextSize.mockClear());

  it('leaves the cached size alone until the account loads, then applies only the saved size', () => {
    const tree = (isHydrated: boolean) => (
      <Provider isHydrated={isHydrated} saved={150}>
        <TextSizeSync />
      </Provider>
    );
    const { rerender } = render(tree(false));
    expect(applyTextSize).not.toHaveBeenCalled();

    rerender(tree(true));
    expect(applyTextSize.mock.calls).toEqual([[150]]);
  });
});
