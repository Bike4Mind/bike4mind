// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { useSidebarSelection, type SidebarSelection } from './useSidebarSelection';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ALL = new Set(['a', 'b', 'c', 'd']);
const DRAWN = ['a', 'b', 'c', 'd'];

type Props = { mode: string; signedIn: boolean | undefined; knownIds: ReadonlySet<string> };

let root: Root | null = null;

afterEach(() => {
  act(() => root?.unmount());
  root = null;
});

function setup(initial: Partial<Props> = {}) {
  const result = { current: null as unknown as SidebarSelection };
  const Probe = (props: Props) => {
    result.current = useSidebarSelection(props);
    return null;
  };
  root = createRoot(document.createElement('div'));
  const rerender = (props: Props) => act(() => root?.render(createElement(Probe, props)));
  rerender({ mode: 'chat', signedIn: true, knownIds: ALL, ...initial });
  return { result, rerender };
}

const ids = (set: ReadonlySet<string>) => [...set].sort();

describe('useSidebarSelection', () => {
  it('toggles a row in and out', () => {
    const { result } = setup();
    act(() => result.current.toggle('a'));
    act(() => result.current.toggle('c'));
    expect(ids(result.current.selected)).toEqual(['a', 'c']);
    act(() => result.current.toggle('a'));
    expect(ids(result.current.selected)).toEqual(['c']);
    expect(result.current.has('c')).toBe(true);
  });

  it('extends a range from the anchor in both directions', () => {
    const { result } = setup();
    act(() => result.current.toggle('b'));
    act(() => result.current.extendTo('d', DRAWN, null, false));
    expect(ids(result.current.selected)).toEqual(['b', 'c', 'd']);
    act(() => result.current.extendTo('a', DRAWN, null, false));
    expect(ids(result.current.selected)).toEqual(['a', 'b']);
  });

  it('falls back to the open row, then the clicked row, when the anchor is not drawn', () => {
    const { result } = setup();
    act(() => result.current.toggle('gone'));
    act(() => result.current.extendTo('c', DRAWN, 'a', false));
    expect(ids(result.current.selected)).toEqual(['a', 'b', 'c']);
    act(() => result.current.clear());
    act(() => result.current.extendTo('c', DRAWN, null, false));
    expect(ids(result.current.selected)).toEqual(['c']);
  });

  it('adds a range to the selection when additive', () => {
    const { result } = setup();
    act(() => result.current.toggle('a'));
    act(() => result.current.toggle('c'));
    act(() => result.current.extendTo('d', DRAWN, null, true));
    expect(ids(result.current.selected)).toEqual(['a', 'c', 'd']);
  });

  it('drops ids that leave knownIds and keeps the same Set when none do', () => {
    const { result, rerender } = setup();
    act(() => result.current.setAll(['a', 'b']));
    const before = result.current.selected;
    rerender({ mode: 'chat', signedIn: true, knownIds: new Set(ALL) });
    expect(result.current.selected).toBe(before);
    // A remote-only search match leaves knownIds when the search clears, and drops silently.
    rerender({ mode: 'chat', signedIn: true, knownIds: new Set(['b', 'c']) });
    expect(ids(result.current.selected)).toEqual(['b']);
  });

  it('keepOnly narrows the selection to the given ids', () => {
    const { result } = setup();
    act(() => result.current.setAll(['a', 'b', 'c']));
    act(() => result.current.keepOnly(['b', 'x']));
    expect(ids(result.current.selected)).toEqual(['b']);
  });

  it('clears on a mode switch', () => {
    const { result, rerender } = setup();
    act(() => result.current.setAll(['a', 'b']));
    rerender({ mode: 'code', signedIn: true, knownIds: ALL });
    expect(result.current.selected.size).toBe(0);
  });

  it('clears when signing out, and not while staying signed out', () => {
    const { result, rerender } = setup();
    act(() => result.current.setAll(['a']));
    rerender({ mode: 'chat', signedIn: false, knownIds: ALL });
    expect(result.current.selected.size).toBe(0);
    act(() => result.current.setAll(['b']));
    rerender({ mode: 'chat', signedIn: false, knownIds: ALL });
    expect(ids(result.current.selected)).toEqual(['b']);
  });
});
