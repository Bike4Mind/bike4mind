// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest';
import {
  CLICK_REF,
  FILE_INPUT_REF,
  FILL_REF,
  pageCall,
  SCROLL_PAGE,
  SNAPSHOT_PAGE,
  type ElementOutcome,
  type SnapshotResult,
} from './pageScripts';

// Indirect eval runs a script at global scope, as executeJavaScript does in the page. The page
// setup goes through it too: the main process's tsconfig has no DOM types to write it against.
const inPage = <T>(script: string): T => (0, eval)(script) as T;
const run = <T>(source: string, ...args: unknown[]): T => inPage<T>(pageCall(source, ...args));

describe('page scripts', () => {
  beforeEach(() => {
    inPage(`
      document.title = 'Sign in';
      document.body.innerHTML =
        '<h1>Welcome back</h1><p>Use your email.</p>' +
        '<form><label for="email">Email</label><input id="email" type="email">' +
        '<label>Password <input type="password" value="hunter2"></label>' +
        '<select aria-label="Currency"><option value="php">PHP</option><option value="usd">USD</option></select>' +
        '<button type="submit">Sign in</button></form>' +
        '<a href="/forgot">Forgot password?</a>' +
        '<div hidden><button>Invisible</button></div>' +
        '<div role="dialog"><p>Cookies?</p><button>Accept</button></div>';
      window.__seen = [];
    `);
  });

  it('outlines the page with refs on interactive elements and never shows a password', () => {
    const snap = run<SnapshotResult>(SNAPSHOT_PAGE, 10_000);
    expect(snap.title).toBe('Sign in');
    expect(snap.text).toContain('# Welcome back');
    expect(snap.text).toContain('[1] input[email] "Email"');
    expect(snap.text).toMatch(/\[2\] input\[password\] "Password"$/m);
    expect(snap.text).not.toContain('hunter2');
    expect(snap.text).toContain('[3] select "Currency" selected="PHP" options=["PHP","USD"]');
    expect(snap.text).toContain('[4] button "Sign in"');
    expect(snap.text).toContain('[5] link "Forgot password?" -> /forgot');
    expect(snap.text).not.toContain('Invisible');
    expect(snap.text).toMatch(/<dialog>\n\s+Cookies\?\n\s+\[6\] button "Accept"/);
    expect(snap.model).toMatchObject({
      url: 'http://localhost:3000/',
      title: 'Sign in',
      actions: [
        { ref: '1', kind: 'type', element: 'input', inputType: 'email', label: 'Email' },
        { ref: '2', kind: 'type', element: 'input', inputType: 'password', label: 'Password' },
        { ref: '3', kind: 'select', element: 'select', label: 'Currency' },
        { ref: '4', kind: 'click', element: 'button', label: 'Sign in' },
        { ref: '5', kind: 'click', element: 'a', label: 'Forgot password?', href: '/forgot' },
        { ref: '6', kind: 'click', element: 'button', label: 'Accept' },
      ],
      truncated: false,
    });
    expect(snap.model.blocks).toEqual(
      expect.arrayContaining([{ id: expect.any(String), kind: 'landmark', role: 'dialog' }])
    );
    expect(JSON.stringify(snap.model)).not.toContain('hunter2');
  });

  it('keeps refs stable across snapshots and numbers new elements after them', () => {
    run(SNAPSHOT_PAGE, 10_000);
    inPage(`document.body.insertAdjacentHTML('afterbegin', '<button>New</button>')`);
    const again = run<SnapshotResult>(SNAPSHOT_PAGE, 10_000);
    expect(again.text).toContain('[7] button "New"');
    expect(again.text).toContain('[4] button "Sign in"');
    expect(again.model.actions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ ref: '7', label: 'New' }),
        expect.objectContaining({ ref: '4', label: 'Sign in' }),
      ])
    );
  });

  it('exposes hidden file inputs and resolves only an eligible field on the expected page', () => {
    inPage(`
      document.body.innerHTML = '<label for="report">Add reports</label>' +
        '<div hidden><input id="report" type="file" multiple></div>' +
        '<input type="file" aria-label="Cover">' +
        '<div hidden><input type="file" aria-label="Disabled" disabled></div>';
    `);
    const snapshot = run<SnapshotResult>(SNAPSHOT_PAGE, 10_000);
    expect(snapshot.model.actions).toEqual([
      { ref: '1', kind: 'upload', element: 'input', label: 'Cover', multiple: false },
      { ref: '2', kind: 'upload', element: 'input', label: 'Add reports', multiple: true },
    ]);
    expect(run<{ id: string }>(FILE_INPUT_REF, '2', 2, snapshot.url).id).toBe('report');
    expect(run(FILE_INPUT_REF, '1', 2, snapshot.url)).toBeNull();
    expect(run(FILE_INPUT_REF, '2', 1, 'https://example.net/')).toBeNull();
  });

  it('keeps a hidden file input when long text after the form fills the snapshot budget', () => {
    inPage(`
      document.body.innerHTML = '<form><button type="button">Choose file</button>' +
        '<input type="file" aria-label="Resume" style="display:none"></form>' +
        '<p>Terms and conditions apply to every upload.</p>'.repeat(400);
    `);
    const snapshot = run<SnapshotResult>(SNAPSHOT_PAGE, 2_000);
    expect(snapshot.truncated).toBe(true);
    expect(snapshot.model.actions).toContainEqual({
      ref: '2',
      kind: 'upload',
      element: 'input',
      label: 'Resume',
      multiple: false,
    });
  });

  it('replaces page-authored malformed and duplicate refs without disturbing valid refs', () => {
    inPage(`
      document.querySelector('button').setAttribute('data-b4m-ref', '9');
      document.querySelector('a').setAttribute('data-b4m-ref', '9');
      document.querySelector('input').setAttribute('data-b4m-ref', 'not-a-ref');
    `);
    const snap = run<SnapshotResult>(SNAPSHOT_PAGE, 10_000);
    const refs = snap.model.actions.map(action => action.ref);
    expect(new Set(refs).size).toBe(refs.length);
    expect(snap.model.actions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ ref: '9', label: 'Sign in' }),
        expect.objectContaining({ ref: '10', label: 'Email' }),
        expect.objectContaining({ ref: '13', label: 'Forgot password?' }),
      ])
    );
    const again = run<SnapshotResult>(SNAPSHOT_PAGE, 10_000);
    expect(again.model.actions.map(action => action.ref)).toEqual(refs);
  });

  it.each(['9007199254740992', '9007199254740990'])('handles page-authored ref %s without overflow', ref => {
    inPage(`document.querySelector('input').setAttribute('data-b4m-ref', '${ref}');`);
    const snap = run<SnapshotResult>(SNAPSHOT_PAGE, 10_000);
    const refs = snap.model.actions.map(action => action.ref);
    expect(new Set(refs).size).toBe(refs.length);
    expect(refs.every(ref => Number.isSafeInteger(Number(ref)))).toBe(true);
  });

  it.each([
    ['text', 'type'],
    ['email', 'type'],
    ['password', 'type'],
    ['checkbox', 'toggle'],
    ['radio', 'toggle'],
    ['button', 'click'],
    ['submit', 'click'],
    ['reset', 'click'],
    ['image', 'click'],
    ['file', 'upload'],
  ])('models input[%s] as a %s action', (inputType, kind) => {
    inPage(`document.body.innerHTML = '<input type="${inputType}" aria-label="Control">';`);
    const snap = run<SnapshotResult>(SNAPSHOT_PAGE, 10_000);
    expect(snap.model.actions).toEqual([expect.objectContaining({ kind, label: 'Control' })]);
  });

  it('stops at the size limit and says so', () => {
    const snap = run<SnapshotResult>(SNAPSHOT_PAGE, 40);
    expect(snap.truncated).toBe(true);
    expect(snap.model.truncated).toBe(true);
    expect(snap.text.length).toBeLessThanOrEqual(40);
  });

  it('bounds the typed model independently of the outline', () => {
    inPage(
      `document.body.innerHTML = Array.from({ length: 100 }, (_, i) => '<p>Paragraph ' + i + ' ' + 'x'.repeat(80) + '</p>').join('')`
    );
    const snap = run<SnapshotResult>(SNAPSHOT_PAGE, 10_000);
    expect(snap.model.truncated).toBe(true);
    expect(JSON.stringify(snap.model).length).toBeLessThanOrEqual(4_100);
    expect(snap.text).toContain('Paragraph 99');
  });

  it('extracts article claims with exact source spans', () => {
    inPage(
      `document.body.innerHTML = '<article><h1>Release notes</h1><p>The launch date is Friday.</p><p>Seats are limited.</p></article>'`
    );
    const snap = run<SnapshotResult>(SNAPSHOT_PAGE, 10_000);
    expect(snap.model.blocks).toEqual([
      { id: 'b1', kind: 'heading', level: 1, text: 'Release notes' },
      { id: 'b2', kind: 'text', text: 'The launch date is Friday.' },
      { id: 'b3', kind: 'text', text: 'Seats are limited.' },
    ]);
    expect(snap.model.claims).toEqual([
      { id: 'c1', text: 'The launch date is Friday.', source: { blockId: 'b2', start: 0, end: 26 } },
      { id: 'c2', text: 'Seats are limited.', source: { blockId: 'b3', start: 0, end: 18 } },
    ]);
  });

  it('clicks by ref and reports a stale ref', () => {
    run(SNAPSHOT_PAGE, 10_000);
    inPage(
      `document.querySelector('a').addEventListener('click', e => { e.preventDefault(); window.__seen.push('click'); })`
    );
    expect(run<ElementOutcome>(CLICK_REF, '5')).toEqual({ ok: true, description: 'Forgot password?' });
    expect(inPage<string[]>('window.__seen')).toEqual(['click']);
    expect(run<ElementOutcome>(CLICK_REF, '99')).toMatchObject({ ok: false, error: expect.stringContaining('ref 99') });
  });

  it('fills through the native setter and fires input and change', () => {
    run(SNAPSHOT_PAGE, 10_000);
    inPage(`
      const input = document.getElementById('email');
      input.addEventListener('input', () => window.__seen.push('input:' + input.value));
      input.addEventListener('change', () => window.__seen.push('change'));
    `);
    expect(run<ElementOutcome>(FILL_REF, '1', 'test@test.com')).toEqual({
      ok: true,
      description: 'filled "test@test.com"',
    });
    expect(inPage<string[]>('window.__seen')).toEqual(['input:test@test.com', 'change']);
    expect(run<ElementOutcome>(FILL_REF, '2', 'secret')).toEqual({ ok: true, description: 'filled a password field' });
    const after = run<SnapshotResult>(SNAPSHOT_PAGE, 10_000);
    expect(JSON.stringify(after.model)).not.toContain('test@test.com');
    expect(JSON.stringify(after.model)).not.toContain('secret');
  });

  it('resolves every modeled form and dialog action through click or type', () => {
    const snap = run<SnapshotResult>(SNAPSHOT_PAGE, 10_000);
    for (const action of snap.model.actions) {
      const outcome =
        action.kind === 'type' || action.kind === 'select'
          ? run<ElementOutcome>(FILL_REF, action.ref, action.kind === 'select' ? 'USD' : 'value')
          : run<ElementOutcome>(CLICK_REF, action.ref);
      expect(outcome.ok, `${action.kind} ref ${action.ref}`).toBe(true);
    }
  });

  it('picks a select option by its text or value, and refuses one that is missing', () => {
    run(SNAPSHOT_PAGE, 10_000);
    expect(run<ElementOutcome>(FILL_REF, '3', 'USD')).toEqual({ ok: true, description: 'selected "USD"' });
    expect(inPage<string>(`document.querySelector('select').value`)).toBe('usd');
    expect(run<ElementOutcome>(FILL_REF, '3', 'EUR')).toMatchObject({ ok: false });
    expect(run<ElementOutcome>(FILL_REF, '4', 'x')).toMatchObject({
      ok: false,
      error: expect.stringContaining('button'),
    });
  });
});

describe('scrolling', () => {
  beforeEach(() => {
    inPage(`
      window.__seen = [];
      Element.prototype.scrollIntoView = function (options) {
        window.__seen.push(this.tagName.toLowerCase() + ':' + this.textContent.trim() + ':' + options.block);
      };
      document.body.innerHTML =
        '<main id="panel" aria-label="Feed" style="overflow-y: auto">' +
        '<h2>Plans</h2><p>The <b>Total</b> due today</p><button>Load more</button>' +
        '<p hidden>Secret pricing</p><script>var pricing = 1;</script></main>';
      // jsdom does no layout: give the panel the metrics of a 600px view onto 3000px of content.
      const panel = document.getElementById('panel');
      Object.defineProperty(panel, 'scrollHeight', { value: 3000 });
      Object.defineProperty(panel, 'clientHeight', { value: 600 });
      Object.defineProperty(panel, 'clientWidth', { value: 800 });
      Object.defineProperty(panel, 'scrollTop', { value: 0, writable: true });
      panel.scrollTo = function (options) { this.scrollTop = options.top; };
      document.elementFromPoint = () => panel.querySelector('p');
    `);
  });

  it('brings a ref to the middle of the view', () => {
    run(SNAPSHOT_PAGE, 10_000);
    expect(run<ElementOutcome>(SCROLL_PAGE, { ref: '1' })).toEqual({ ok: true, description: 'Load more' });
    expect(inPage<string[]>('window.__seen')).toEqual(['button:Load more:center']);
  });

  it('finds the first visible element holding some text, even split across inline tags', () => {
    expect(run<ElementOutcome>(SCROLL_PAGE, { text: 'plans' })).toEqual({ ok: true, description: 'Plans' });
    expect(run<ElementOutcome>(SCROLL_PAGE, { text: 'total due' })).toEqual({
      ok: true,
      description: 'The Total due today',
    });
  });

  it('reports a ref or text that matches nothing, never touching a null', () => {
    expect(run<ElementOutcome>(SCROLL_PAGE, { ref: '99' })).toEqual({
      ok: false,
      error: 'No element matched ref 99; take a browser_snapshot for current refs.',
    });
    // Hidden and script text do not count as on the page.
    expect(run<ElementOutcome>(SCROLL_PAGE, { text: 'pricing' })).toEqual({
      ok: false,
      error: 'No visible element matched text "pricing"; take a browser_snapshot for current refs.',
    });
    expect(inPage<string[]>('window.__seen')).toEqual([]);
  });

  it('scrolls the panel under the middle of the view when the document does not scroll', () => {
    expect(run<ElementOutcome>(SCROLL_PAGE, { direction: 'down' })).toEqual({
      ok: true,
      description: 'Scrolled down 540px in the scrollable main "Feed" (now 540px of 2400px).',
    });
    expect(run<ElementOutcome>(SCROLL_PAGE, { direction: 'up', pixels: 100 })).toMatchObject({
      description: expect.stringMatching(/^Scrolled up 100px .*\(now 440px of 2400px\)/),
    });
    expect(run<ElementOutcome>(SCROLL_PAGE, { direction: 'bottom' })).toMatchObject({
      description: 'Scrolled to the bottom of the scrollable main "Feed" (now 2400px of 2400px).',
    });
    expect(run<ElementOutcome>(SCROLL_PAGE, { direction: 'down', pages: 2 })).toEqual({
      ok: true,
      description: 'Already at the bottom of the scrollable main "Feed"; nothing moved.',
    });
  });

  it('leaves the scroll position unchanged when the expected address no longer matches', () => {
    expect(run<ElementOutcome>(SCROLL_PAGE, { direction: 'down' }, 'http://localhost:3000/other')).toMatchObject({
      ok: false,
    });
    expect(inPage("document.querySelector('main').scrollTop")).toBe(0);
  });

  it('falls back to the largest scrolling panel when nothing scrolls under the middle', () => {
    inPage(`document.elementFromPoint = () => null;`);
    expect(run<ElementOutcome>(SCROLL_PAGE, { direction: 'down' })).toMatchObject({
      description: expect.stringContaining('the scrollable main "Feed"'),
    });
  });

  it('says so when nothing on the page scrolls', () => {
    inPage(`document.body.innerHTML = '<p>Short</p>'; document.elementFromPoint = () => null;`);
    expect(run<ElementOutcome>(SCROLL_PAGE, { direction: 'down' })).toMatchObject({
      ok: false,
      error: expect.stringContaining('Nothing on this page scrolls'),
    });
  });

  it('outlines only what is in view when asked to', () => {
    inPage(`
      window.innerHeight = 600;
      window.innerWidth = 800;
      const at = (selector, top) => {
        document.querySelector(selector).getBoundingClientRect = () =>
          ({ top, bottom: top + 20, left: 0, right: 100, width: 100, height: 20 });
      };
      at('h2', -400);
      at('p', 100);
      at('b', 100);
      at('button', 900);
    `);
    const snap = run<SnapshotResult>(SNAPSHOT_PAGE, 10_000, true);
    expect(snap.text).toContain('The');
    expect(snap.text).not.toContain('Plans');
    expect(snap.text).not.toContain('Load more');
  });
});
