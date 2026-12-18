// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  FIND_CURRENT_HIGHLIGHT,
  FIND_HIGHLIGHT,
  clearMatches,
  openToRange,
  paintMatches,
  scopeRanges,
} from './findHighlight';
import { renderToStaticMarkup } from 'react-dom/server';
import { ReplyMarkdown } from './markdown/ReplyMarkdown';
import { countOccurrences, findPattern } from './threadFind';

const html = (markup: string) => {
  const root = document.createElement('div');
  root.innerHTML = markup;
  return root;
};

/** The first 'needle' under `root`, as a range. */
const scopeRangesIn = (root: Element): Range => {
  root.setAttribute('data-find-scope', 'r');
  return scopeRanges(root, findPattern('needle', false)!)[0]!;
};

describe('scopeRanges', () => {
  it('matches across inline markup as one range', () => {
    const root = html('<div data-find-scope="a">say <b>nee</b>dle twice: needle</div>');
    const ranges = scopeRanges(root.firstElementChild!, findPattern('needle', false)!);
    expect(ranges.map(range => range.toString())).toEqual(['needle', 'needle']);
  });

  it('leaves text that belongs to a nested scope to that scope', () => {
    const root = html('<div data-find-scope="round">needle <div data-find-scope="tool">needle needle</div></div>');
    const [round, tool] = root.querySelectorAll('[data-find-scope]');
    expect(scopeRanges(round!, findPattern('needle', false)!)).toHaveLength(1);
    expect(scopeRanges(tool!, findPattern('needle', false)!)).toHaveLength(2);
  });

  it('keeps the body of a closed details in the walk, so its matches hold their place', () => {
    const root = html(
      '<div data-find-scope="a"><details><summary>x</summary><pre>needle</pre></details><p>needle</p></div>'
    );
    const ranges = scopeRanges(root.firstElementChild!, findPattern('needle', false)!);
    expect(ranges.map(range => range.startContainer.parentElement?.tagName)).toEqual(['PRE', 'P']);
  });

  it('skips drawn chrome marked as not in the data, nested or not', () => {
    const root = html(
      '<div data-find-scope="a"><span data-find-skip>needle</span><div data-find-skip><b>needle</b></div>' +
        '<p>needle</p></div>'
    );
    const ranges = scopeRanges(root.firstElementChild!, findPattern('needle', false)!);
    expect(ranges).toHaveLength(1);
    expect(ranges[0]!.startContainer.parentElement?.tagName).toBe('P');
  });

  it('counts math once, skipping the hidden MathML copy', () => {
    const root = html(
      '<div data-find-scope="a"><span class="katex"><span class="katex-mathml"><math><mi>x</mi></math></span>' +
        '<span class="katex-html">x</span></span></div>'
    );
    expect(scopeRanges(root.firstElementChild!, findPattern('x', false)!)).toHaveLength(1);
  });
});

describe('find over a rendered reply', () => {
  it('matches a typed space against the non-breaking one drawn before a citation marker', () => {
    const text = 'see item [2] here';
    const root = html(`<div data-find-scope="r">${renderToStaticMarkup(<ReplyMarkdown text={text} />)}</div>`);
    expect(root.textContent).toContain('item\u00a0[2]');
    const pattern = findPattern('item [2]', false)!;
    expect(countOccurrences(text, pattern)).toBe(1);
    expect(scopeRanges(root.firstElementChild!, pattern).map(range => range.toString())).toEqual(['item\u00a0[2]']);
  });
});

describe('openToRange', () => {
  it('opens every closed details around the range and says so', () => {
    const root = html(
      '<details><summary>x</summary><details><summary>y</summary><pre>needle</pre></details></details>'
    );
    const [outer, inner] = root.querySelectorAll('details');
    const range = scopeRangesIn(root);

    expect(openToRange(range)).toBe(true);
    expect([outer!.open, inner!.open]).toEqual([true, true]);
    expect(openToRange(range)).toBe(false);
  });

  it('leaves a range that is already on screen alone', () => {
    const root = html('<details open><summary>x</summary><pre>needle</pre></details><p>needle</p>');
    expect(openToRange(scopeRangesIn(root))).toBe(false);
  });
});

describe('paintMatches', () => {
  const registry = new Map<string, Range[]>();

  afterEach(() => {
    vi.unstubAllGlobals();
    registry.clear();
  });

  const stubHighlightApi = () => {
    vi.stubGlobal('CSS', {
      highlights: {
        set: (name: string, highlight: { ranges: Range[] }) => registry.set(name, highlight.ranges),
        delete: (name: string) => registry.delete(name),
      },
    });
    vi.stubGlobal(
      'Highlight',
      class {
        ranges: Range[];
        constructor(...ranges: Range[]) {
          this.ranges = ranges;
        }
      }
    );
  };

  it('paints every drawn match and returns the current one, clamped to what its scope draws', () => {
    stubHighlightApi();
    const root = html('<p data-find-scope="a">needle</p><p data-find-scope="b">needle and needle</p><p>needle</p>');
    const painted = paintMatches(root, findPattern('needle', false)!, { scope: 'b', occurrence: 5 });
    const current = painted?.range;
    expect(painted?.exact).toBe(false);
    expect(registry.get(FIND_HIGHLIGHT)).toHaveLength(3);
    expect(registry.get(FIND_CURRENT_HIGHLIGHT)).toEqual([current]);
    expect(current?.startContainer.parentElement?.getAttribute('data-find-scope')).toBe('b');
    expect(current?.startOffset).toBe('needle and '.length);

    clearMatches();
    expect(registry.size).toBe(0);
  });

  it('returns null while the current scope is not drawn yet, and is a no-op without the API', () => {
    const root = html('<p data-find-scope="a">needle</p>');
    expect(paintMatches(root, findPattern('needle', false)!, { scope: 'missing', occurrence: 0 })).toBeNull();
    expect(paintMatches(root, findPattern('needle', false)!, { scope: 'a', occurrence: 0 })).toMatchObject({
      exact: true,
    });
    expect(paintMatches(root, findPattern('needle', false)!, { scope: 'a', occurrence: 0 })?.range.toString()).toBe(
      'needle'
    );
  });
});
