import { mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { MAX_BROWSER_TABS } from '@shared/browserTabs';
import type { ChatMedia } from '@shared/chat';
import {
  browserBack,
  browserClick,
  browserEvaluate,
  browserNavigate,
  browserPress,
  browserScreenshot,
  browserScroll,
  browserSnapshot,
  browserTabs,
  browserType,
  browserUpload,
  isLocalUrl,
} from './browserTools';
import type { BrowserPage, BrowserTabInfo, ToolContext } from './types';

function fakePage(start = ''): BrowserPage & { url: string; events: string[] } {
  const page = {
    url: start,
    events: [] as string[],
    currentUrl: () => page.url,
    frameUrls: vi.fn(() => (page.url ? [page.url] : [])),
    navigate: vi.fn(async (url: string) => {
      page.url = url;
      return { url, title: 'Home', status: 200 };
    }),
    back: vi.fn(async () => undefined),
    snapshot: vi.fn(async () => ({
      url: page.url,
      title: 'Home',
      text: '[1] button "Add"',
      truncated: false,
      model: {
        url: page.url,
        title: 'Home',
        capturedAt: '2026-10-24T12:00:00.000Z',
        blocks: [],
        actions: [{ ref: '1', kind: 'click' as const, element: 'button', label: 'Add' }],
        claims: [],
        truncated: false,
      },
    })),
    click: vi.fn(async () => 'Add'),
    scroll: vi.fn(async () => 'Pricing plans'),
    fill: vi.fn(async () => 'filled "x"'),
    setFiles: vi.fn(async () => undefined),
    press: vi.fn(async () => undefined),
    screenshot: vi.fn(async () => Buffer.from('png')),
    evaluate: vi.fn(async () => ({ level: 2 })),
    drainEvents: () => page.events.splice(0),
    settle: vi.fn(async () => undefined),
    close: vi.fn(async () => undefined),
    stop: vi.fn(),
  };
  return page;
}

/** A tab strip shaped like BrowserManager's: ids in opening order, the neighbour active after a close. */
function fakeTabs(first: BrowserPage) {
  const open = [{ id: 1, page: first }];
  let active = 1;
  let nextId = 2;
  const info = (entry: (typeof open)[number]): BrowserTabInfo => ({
    id: entry.id,
    title: entry.page.currentUrl() ? 'Home' : '',
    url: entry.page.currentUrl(),
    active: entry.id === active,
  });
  const named = (id: number) => {
    const entry = open.find(candidate => candidate.id === id);
    if (!entry) throw new Error(`There is no tab ${id}.`);
    return entry;
  };
  return {
    open,
    page: async () => named(active).page,
    tabs: () => open.map(info),
    newTab: async () => {
      if (open.length >= MAX_BROWSER_TABS) return null;
      const entry = { id: nextId++, page: fakePage() };
      open.push(entry);
      active = entry.id;
      return entry.page;
    },
    selectTab: async (id: number) => {
      active = named(id).id;
      return info(named(id));
    },
    closeTab: async (id: number) => {
      const entry = named(id);
      const closed = info(entry);
      const index = open.indexOf(entry);
      open.splice(index, 1);
      if (active === id) active = (open[index] ?? open[index - 1])?.id ?? 0;
      return closed;
    },
  };
}

function contextFor(page: BrowserPage, importedSites: readonly string[] = []) {
  const media: ChatMedia[] = [];
  const images: { bytes: Buffer; mimeType: string }[] = [];
  const labels: string[] = [];
  const tabs = fakeTabs(page);
  const context: ToolContext = {
    roots: ['/repo'],
    signal: new AbortController().signal,
    browser: {
      page: tabs.page,
      tabs: tabs.tabs,
      newTab: tabs.newTab,
      selectTab: tabs.selectTab,
      closeTab: tabs.closeTab,
      usesImportedCookies: url => importedSites.some(site => new URL(url).hostname === site),
      keepScreenshot: async (bytes, caption) => ({
        kind: 'image',
        url: 'b4m-media://m/s/1.png',
        mimeType: 'image/png',
        byteLength: bytes.length,
        caption,
      }),
    },
    report: {
      progress: () => undefined,
      media: item => media.push(item),
      notice: () => undefined,
      label: text => labels.push(text),
      moved: () => undefined,
      diff: () => undefined,
      detail: () => undefined,
      image: (bytes, mimeType) => images.push({ bytes, mimeType }),
    },
  };
  return { context, media, images, labels, open: tabs.open };
}

describe('isLocalUrl', () => {
  it('treats dev servers as local and real sites as not', () => {
    expect(isLocalUrl('http://localhost:3080/app')).toBe(true);
    expect(isLocalUrl('http://127.0.0.1:5173')).toBe(true);
    expect(isLocalUrl('http://[::1]:3000')).toBe(true);
    expect(isLocalUrl('http://budget.test')).toBe(true);
    expect(isLocalUrl('https://example.com')).toBe(false);
    expect(isLocalUrl('https://localhost.example.com')).toBe(false);
    expect(isLocalUrl('not a url')).toBe(false);
  });
});

describe('browser_upload', () => {
  async function fixture(test: (root: string, file: string) => Promise<void>) {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'browser-upload-')));
    const file = join(root, 'report.txt');
    try {
      await writeFile(file, 'report');
      await test(root, file);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }

  it('selects a shared file for the approved site and returns its snapshot', async () => {
    await fixture(async (root, file) => {
      const page = fakePage('https://example.com/submit');
      const { context } = contextFor(page, ['example.com']);
      context.roots = [root];
      const input = { ref: '[3]', paths: ['report.txt'] };

      const approval = await browserUpload.approval!(input, context);
      expect(approval).toMatchObject({ effects: ['remote-write', 'identity'], allowOnce: true });
      expect(approval.detail).toContain(file);
      expect(approval.detail).toContain('https://example.com');
      context.approvedKey = approval.key;

      await expect(browserUpload.run(input, context)).resolves.toContain('Selected "report.txt" for [3]');
      expect(page.setFiles).toHaveBeenCalledWith('3', [file], 'https://example.com/submit', context.signal);
    });
  });

  it('refuses to share files outside the granted folders or in protected locations', async () => {
    await fixture(async (root, file) => {
      const page = fakePage('https://example.com/submit');
      const { context } = contextFor(page);
      context.roots = [root];
      const outside = await mkdtemp(join(tmpdir(), 'browser-upload-outside-'));
      try {
        const secret = join(outside, 'secret.txt');
        await writeFile(secret, 'secret');
        await symlink(secret, join(root, 'link.txt'), 'file');
        const input = { ref: '3', paths: ['link.txt'] };
        await expect(browserUpload.approval!(input, context)).rejects.toHaveProperty('name', 'PathAccessDenied');
        context.protectedPaths = [file];
        await expect(browserUpload.approval!({ ref: '3', paths: [file] }, context)).rejects.toThrow(
          'protected location'
        );
        expect(page.setFiles).not.toHaveBeenCalled();
      } finally {
        await rm(outside, { recursive: true, force: true });
      }
    });
  });

  it('refuses to select the file after the destination changes during approval', async () => {
    await fixture(async (root, file) => {
      const page = fakePage('https://example.com/submit');
      const { context } = contextFor(page);
      context.roots = [root];
      const input = { ref: '3', paths: [file] };
      context.approvedKey = (await browserUpload.approval!(input, context)).key;
      page.url = 'https://other.example/submit';
      await expect(browserUpload.run(input, context)).rejects.toThrow('destination or file paths changed');
      expect(page.setFiles).not.toHaveBeenCalled();
    });
  });
});

describe('browser tools', () => {
  it('opens a local page unasked and returns its snapshot with what happened on the way', async () => {
    const page = fakePage();
    const { context } = contextFor(page);
    expect(await browserNavigate.needsApproval!({ url: 'localhost:3080' }, context)).toBe(false);
    page.events.push('GET http://localhost:3080/api/me -> HTTP 401');

    const result = await browserNavigate.run({ url: 'localhost:3080' }, context);
    expect(page.navigate).toHaveBeenCalledWith('http://localhost:3080/');
    expect(result).toContain('Loaded http://localhost:3080/ (HTTP 200).');
    expect(result).toContain('[1] button "Add"');
    expect(result).toContain('- GET http://localhost:3080/api/me -> HTTP 401');
  });

  it('asks per origin before opening a real site, and refuses other schemes outright', async () => {
    const { context } = contextFor(fakePage());
    expect(await browserNavigate.needsApproval!({ url: 'example.com/cart' }, context)).toBe(true);
    const prompt = await browserNavigate.approval!({ url: 'example.com/cart' }, context);
    expect(prompt).toMatchObject({ detail: 'Open https://example.com/cart', key: 'browser-open:https://example.com' });
    expect(() => browserNavigate.needsApproval!({ url: 'file:///etc/passwd' }, context)).toThrow(/http and https/);
  });

  it('acts freely on a local page but asks before acting on a real site', async () => {
    const local = contextFor(fakePage('http://localhost:3080/app'));
    expect(await browserClick.needsApproval!({ ref: '1' }, local.context)).toBe(false);

    const remote = contextFor(fakePage('https://shop.example.com/checkout'));
    expect(await browserClick.needsApproval!({ ref: '1' }, remote.context)).toBe(true);
    expect(await browserClick.approval!({ ref: '1' }, remote.context)).toMatchObject({
      detail: 'Click on https://shop.example.com (element 1)',
      key: 'browser-act:https://shop.example.com',
    });
  });

  /** Anonymous and consented-origin scripts follow the mode, independently of click allowances. */
  it('gates a script on a real site like a click: only "Ask for approval" asks', async () => {
    const local = contextFor(fakePage('http://localhost:3080/app'));
    expect(await browserEvaluate.needsApproval!({ expression: '1' }, local.context)).toBe(false);

    const remote = contextFor(fakePage('https://app.example.com/inbox'));
    expect(await browserEvaluate.needsApproval!({ expression: '1' }, remote.context)).toBe(true);
    const plain = await browserEvaluate.approval!({ expression: '1' }, remote.context);
    expect(plain).toMatchObject({ key: 'browser-script:https://app.example.com' });
    expect(plain.askInAuto).toBeUndefined();
    expect(plain.askInFull).toBeUndefined();

    const imported = contextFor(fakePage('https://app.example.com/inbox'), ['app.example.com']);
    imported.context.isStanding = key => key === 'browser-open-as-you:https://app.example.com';
    const signedIn = await browserEvaluate.approval!({ expression: '1' }, imported.context);
    expect(signedIn.askInAuto).toBeUndefined();
    expect(signedIn.askInFull).toBeUndefined();
  });

  /** Opening a site the USER imported their own Chrome cookies for is the one browser card every mode keeps. */
  describe('a site carrying the user imported cookies', () => {
    it('asks before opening it in Approve for me and Ask mode, and not in Full access', async () => {
      const { context } = contextFor(fakePage(), ['shop.example.com']);
      expect(await browserNavigate.needsApproval!({ url: 'shop.example.com/cart' }, context)).toBe(true);
      expect(await browserNavigate.approval!({ url: 'shop.example.com/cart' }, context)).toMatchObject({
        detail: 'Open https://shop.example.com/cart as your signed-in shop.example.com session',
        key: 'browser-open-as-you:https://shop.example.com',
        askInAuto: true,
        reasonCodes: ['signed-in-site'],
        stopCodes: { auto: ['signed-in-site'], full: [] },
      });
      expect((await browserNavigate.approval!({ url: 'shop.example.com/cart' }, context)).askInFull).toBeUndefined();
    });

    it('reports the ask for every site, and the host only when the user named it', async () => {
      const unnamed = contextFor(fakePage(), ['shop.example.com']).context;
      unnamed.userText = async () => ['please look at the cart'];
      expect(await browserNavigate.approval!({ url: 'shop.example.com/cart' }, unnamed)).toMatchObject({
        askInAuto: true,
      });

      const named = contextFor(fakePage(), ['shop.example.com']).context;
      named.userText = async () => ['please look at the cart on shop.example.com'];
      const prompt = await browserNavigate.approval!({ url: 'shop.example.com/cart' }, named);
      expect(prompt).toMatchObject({ askInAuto: true, namedSite: 'shop.example.com' });
      expect(prompt.key).toBe('browser-open-as-you:https://shop.example.com');
      expect((await browserNavigate.approval!({ url: 'shop.example.com/cart' }, unnamed)).namedSite).toBeUndefined();
    });

    it('does not ask again to act on, read or script an origin with standing consent', async () => {
      const { context } = contextFor(fakePage('https://shop.example.com/checkout'), ['shop.example.com']);
      context.isStanding = key => key === 'browser-open-as-you:https://shop.example.com';
      for (const prompt of [
        await browserClick.approval!({ ref: '1' }, context),
        await browserEvaluate.approval!({ expression: '1' }, context),
      ]) {
        expect(prompt.askInAuto).toBeUndefined();
        expect(prompt.askInFull).toBeUndefined();
        expect(prompt.detail).not.toMatch(/signed/i);
      }
      expect(await browserSnapshot.needsApproval!({}, context)).toBe(false);
    });

    it('leaves a local dev server free to open and act on, even with imported cookies for it', async () => {
      const { context } = contextFor(fakePage('http://localhost:3080/app'), ['localhost']);
      expect(await browserClick.needsApproval!({ ref: '1' }, context)).toBe(false);
      expect(await browserNavigate.needsApproval!({ url: 'localhost:3000/admin' }, context)).toBe(false);
    });
  });

  it('returns the page after a click, accepting a bracketed ref', async () => {
    const page = fakePage('http://localhost:3080/app');
    const result = await browserClick.run({ ref: '[1]' }, contextFor(page).context);
    expect(page.click).toHaveBeenCalledWith('1');
    expect(page.settle).toHaveBeenCalled();
    expect(result).toMatch(
      /^Clicked \[1\] Add\.\nPage: Home - http:\/\/localhost:3080\/app\n\n\[1\] button "Add"\n\nTyped page model:\n\{/
    );
    expect(result).toContain('"actions":[{"ref":"1","kind":"click","element":"button","label":"Add"}]');
  });

  it('fills and optionally submits', async () => {
    const page = fakePage('http://localhost:3080/login');
    const result = await browserType.run({ ref: '2', text: 'x', submit: true }, contextFor(page).context);
    expect(page.fill).toHaveBeenCalledWith('2', 'x');
    expect(page.press).toHaveBeenCalledWith('Enter');
    expect(result).toContain('[2] filled "x", then pressed Enter.');
  });

  it('shows a screenshot to both the user and the model', async () => {
    const page = fakePage('http://localhost:3080/app/achievements');
    const { context, media, images } = contextFor(page);
    const result = await browserScreenshot.run({ caption: 'Achievements after the first transaction' }, context);
    expect(result).toContain('Captured a screenshot of http://localhost:3080/app/achievements');
    expect(media).toEqual([
      expect.objectContaining({ kind: 'image', caption: 'Achievements after the first transaction' }),
    ]);
    expect(images).toEqual([{ bytes: Buffer.from('png'), mimeType: 'image/png' }]);
  });

  it('needs an open page for the reading tools', async () => {
    const { context } = contextFor(fakePage());
    await expect(browserSnapshot.run({}, context)).rejects.toThrow(/browser_navigate first/);
    await expect(browserScreenshot.run({}, context)).rejects.toThrow(/browser_navigate first/);
    await expect(browserEvaluate.run({ expression: '1' }, context)).rejects.toThrow(/browser_navigate first/);
  });

  it('returns an evaluated value as JSON', async () => {
    const page = fakePage('http://localhost:3080/app');
    expect(await browserEvaluate.run({ expression: 'x' }, contextFor(page).context)).toBe('{\n "level": 2\n}');
  });

  describe('browser_scroll', () => {
    it('brings a ref into view and shows only what is in view now', async () => {
      const page = fakePage('http://localhost:3080/app');
      const result = await browserScroll.run({ ref: '[12]' }, contextFor(page).context);
      expect(page.scroll).toHaveBeenCalledWith({ ref: '12' });
      expect(page.snapshot).toHaveBeenCalledWith(expect.any(Number), true);
      expect(result).toMatch(/^Scrolled \[12\] Pricing plans into view\. What is in view now:\nPage: Home/);
    });

    it('finds an element by its text', async () => {
      const page = fakePage('http://localhost:3080/app');
      const labels: string[] = [];
      const { context } = contextFor(page);
      const result = await browserScroll.run(
        { text: 'Pricing' },
        { ...context, report: { ...context.report!, label: text => labels.push(text) } }
      );
      expect(page.scroll).toHaveBeenCalledWith({ text: 'Pricing' });
      expect(result).toContain('Scrolled to the first element containing "Pricing": Pricing plans.');
      expect(labels).toEqual(['Scrolled to Pricing']);
    });

    it('scrolls by direction, a page by default or the amount asked for', async () => {
      const page = fakePage('http://localhost:3080/app');
      vi.mocked(page.scroll).mockResolvedValue('Scrolled down 720px in the page (now 720px of 4000px).');
      const { context } = contextFor(page);

      const result = await browserScroll.run({ direction: 'down' }, context);
      expect(page.scroll).toHaveBeenLastCalledWith({ direction: 'down' });
      expect(result).toMatch(/^Scrolled down 720px in the page \(now 720px of 4000px\)\. What is in view now:/);

      await browserScroll.run({ direction: 'Up', amount: 300, unit: 'pixels' }, context);
      expect(page.scroll).toHaveBeenLastCalledWith({ direction: 'up', pixels: 300 });
      await browserScroll.run({ direction: 'down', amount: 2.5 }, context);
      expect(page.scroll).toHaveBeenLastCalledWith({ direction: 'down', pages: 2.5 });
    });

    it('passes on a target that matched nothing as a plain error, without a snapshot', async () => {
      const page = fakePage('http://localhost:3080/app');
      vi.mocked(page.scroll).mockRejectedValue(
        new Error('No element matched ref 99; take a browser_snapshot for current refs.')
      );
      await expect(browserScroll.run({ ref: '99' }, contextFor(page).context)).rejects.toThrow(
        /^No element matched ref 99; take a browser_snapshot for current refs\.$/
      );
      expect(page.snapshot).not.toHaveBeenCalled();
    });

    it('wants exactly one target and a sane amount', async () => {
      const { context } = contextFor(fakePage('http://localhost:3080/app'));
      await expect(browserScroll.run({}, context)).rejects.toThrow(/exactly one of/);
      await expect(browserScroll.run({ ref: '1', direction: 'down' }, context)).rejects.toThrow(/exactly one of/);
      await expect(browserScroll.run({ direction: 'sideways' }, context)).rejects.toThrow(/must be one of/);
      await expect(browserScroll.run({ direction: 'down', amount: -1 }, context)).rejects.toThrow(/positive/);
      await expect(browserScroll.run({ ref: '12"]' }, context)).rejects.toThrow(
        /^No element matched ref 12"; take a browser_snapshot/
      );
    });

    it('takes a numeric ref and never turns a small pixel amount into a full page', async () => {
      const page = fakePage('http://localhost:3080/app');
      const { context } = contextFor(page);
      await browserScroll.run({ ref: 12 }, context);
      expect(page.scroll).toHaveBeenLastCalledWith({ ref: '12' });
      await browserScroll.run({ direction: 'down', amount: 0.4, unit: 'pixels' }, context);
      expect(page.scroll).toHaveBeenLastCalledWith({ direction: 'down', pixels: 1 });
    });

    it('is gated like a click', async () => {
      const remote = contextFor(fakePage('https://shop.example.com/'));
      expect(await browserScroll.needsApproval!({ direction: 'down' }, remote.context)).toBe(true);
      const local = contextFor(fakePage('http://localhost:3080/app'));
      expect(await browserScroll.needsApproval!({ direction: 'down' }, local.context)).toBe(false);
    });
  });

  it('adds a hint to a script that read a property of nothing, keeping the page message', async () => {
    const page = fakePage('http://localhost:3080/app');
    vi.mocked(page.evaluate).mockRejectedValue(
      new TypeError("Cannot read properties of null (reading 'scrollIntoView')")
    );
    const run = browserEvaluate.run(
      { expression: "document.querySelector('#x').scrollIntoView()" },
      contextFor(page).context
    );
    await expect(run).rejects.toThrow(
      /^Cannot read properties of null \(reading 'scrollIntoView'\)\nHint: a selector probably matched nothing\..*optional chaining.*browser_scroll/s
    );
  });

  it('passes other script errors on unchanged', async () => {
    const page = fakePage('http://localhost:3080/app');
    const failure = new ReferenceError('foo is not defined');
    vi.mocked(page.evaluate).mockRejectedValue(failure);
    await expect(browserEvaluate.run({ expression: 'foo' }, contextFor(page).context)).rejects.toBe(failure);
  });

  it('refuses when the session has no browser', async () => {
    await expect(
      browserNavigate.run({ url: 'localhost:3000' }, { roots: [], signal: new AbortController().signal })
    ).rejects.toThrow(/not available/);
  });
});

describe('browser tools at a stop or a deadline', () => {
  it('says when a page was cut off still loading, and still returns what arrived', async () => {
    const page = fakePage();
    vi.mocked(page.navigate).mockResolvedValueOnce({
      url: 'http://localhost:3080/',
      title: 'Home',
      status: 200,
      stillLoading: true,
    });
    const { context } = contextFor(page);

    const result = await browserNavigate.run({ url: 'localhost:3080' }, context);
    expect(result).toContain('Loaded http://localhost:3080/ (HTTP 200), but it was still loading at the time limit');
    expect(result).toContain('[1] button "Add"');
  });

  it('stops the page loading and ends the step when the turn is stopped', async () => {
    const page = fakePage('http://localhost:3080/');
    vi.mocked(page.navigate).mockReturnValueOnce(new Promise(() => undefined));
    const controller = new AbortController();
    const { context } = contextFor(page);

    const running = browserNavigate.run({ url: 'localhost:3080/slow' }, { ...context, signal: controller.signal });
    await vi.waitFor(() => expect(page.navigate).toHaveBeenCalled());
    controller.abort();

    await expect(running).rejects.toThrow(/^Stopped: the turn was interrupted/);
    expect(page.stop).toHaveBeenCalledTimes(1);
  });

  it('refuses to start a step once the turn is already stopped', async () => {
    const page = fakePage('http://localhost:3080/');
    const controller = new AbortController();
    controller.abort();
    const { context } = contextFor(page);

    await expect(browserSnapshot.run({}, { ...context, signal: controller.signal })).rejects.toThrow(/^Stopped/);
    expect(page.snapshot).not.toHaveBeenCalled();
  });
});

describe('browser tabs', () => {
  const pageOf = (open: { id: number; page: BrowserPage }[], id: number) =>
    open.find(entry => entry.id === id)?.page as ReturnType<typeof fakePage>;

  it('lists every tab with its id, title, url and which one is active', async () => {
    const { context } = contextFor(fakePage('http://localhost:3080/'));
    await browserTabs.run({ action: 'new' }, context);

    const listed = await browserTabs.run({ action: 'list' }, context);
    expect(listed).toContain(`2 of at most ${MAX_BROWSER_TABS} tabs open:`);
    expect(listed).toContain('- tab 1: Home - http://localhost:3080/');
    expect(listed).toContain('- tab 2 (active): (untitled) - (no page yet)');
  });

  it('opens a url in a new tab, leaving the old page where it was', async () => {
    const first = fakePage('http://localhost:3080/a');
    const { context, open, labels } = contextFor(first);

    const result = await browserTabs.run({ action: 'new', url: 'localhost:3080/b' }, context);

    expect(first.navigate).not.toHaveBeenCalled();
    expect(pageOf(open, 2).navigate).toHaveBeenCalledWith('http://localhost:3080/b');
    expect(result).toContain('Loaded http://localhost:3080/b (HTTP 200).');
    expect(labels.at(-1)).toBe('Opened tab: localhost:3080');
  });

  it('points every other tool at the active tab after a switch', async () => {
    const first = fakePage('http://localhost:3080/a');
    const { context, open, labels } = contextFor(first);
    await browserTabs.run({ action: 'new', url: 'localhost:3080/b' }, context);

    await browserClick.run({ ref: '1' }, context);
    expect(pageOf(open, 2).click).toHaveBeenCalledTimes(1);
    expect(first.click).not.toHaveBeenCalled();

    const switched = await browserTabs.run({ action: 'select', id: '1' }, context);
    expect(switched).toContain('Switched to tab 1.');
    expect(labels.at(-1)).toBe('Switched to tab: Home');
    await browserClick.run({ ref: '1' }, context);
    expect(first.click).toHaveBeenCalledTimes(1);
  });

  it('closes a tab and hands the active slot to its neighbour', async () => {
    const { context, open, labels } = contextFor(fakePage('http://localhost:3080/a'));
    await browserTabs.run({ action: 'new', url: 'localhost:3080/b' }, context);

    const result = await browserTabs.run({ action: 'close', id: 2 }, context);
    expect(result).toContain('Closed tab 2.');
    expect(result).toContain('- tab 1 (active)');
    expect(labels.at(-1)).toBe('Closed tab: Home');
    expect(open.map(entry => entry.id)).toEqual([1]);
  });

  it('refuses a tab id it cannot read, and an action it does not know', async () => {
    const { context } = contextFor(fakePage());
    await expect(browserTabs.run({ action: 'select' }, context)).rejects.toThrow(/"id" is required/);
    await expect(browserTabs.run({ action: 'close', id: 'two' }, context)).rejects.toThrow(/"id" is required/);
    await expect(browserTabs.run({ action: 'select', id: 9 }, context)).rejects.toThrow('There is no tab 9.');
    await expect(browserTabs.run({ action: 'move' }, context)).rejects.toThrow(/must be one of list, new/);
  });

  it('says so at the cap rather than opening another', async () => {
    const { context } = contextFor(fakePage());
    for (let i = 1; i < MAX_BROWSER_TABS; i++) await browserTabs.run({ action: 'new' }, context);

    await expect(browserTabs.run({ action: 'new' }, context)).rejects.toThrow(/already has 10 tabs open/);
  });

  it('opens a tab to a url under browser_navigate approval rules, and asks nothing for the rest', async () => {
    const { context } = contextFor(fakePage('https://example.com/'));
    expect(await browserTabs.needsApproval!({ action: 'new', url: 'localhost:3080' }, context)).toBe(false);
    expect(await browserTabs.needsApproval!({ action: 'new', url: 'example.com/cart' }, context)).toBe(true);
    expect(await browserTabs.approval!({ action: 'new', url: 'example.com/cart' }, context)).toMatchObject({
      detail: 'Open https://example.com/cart',
      key: 'browser-open:https://example.com',
    });
    for (const input of [
      { action: 'new' },
      { action: 'list' },
      { action: 'select', id: 1 },
      { action: 'close', id: 1 },
    ]) {
      expect(await browserTabs.needsApproval!(input, context)).toBe(false);
    }
  });

  it('opens browser_navigate in a new tab when asked, and in the active one past the cap', async () => {
    const first = fakePage('http://localhost:3080/a');
    const { context, open, labels } = contextFor(first);

    await browserNavigate.run({ url: 'localhost:3080/b', new_tab: true }, context);
    expect(first.navigate).not.toHaveBeenCalled();
    expect(pageOf(open, 2).navigate).toHaveBeenCalledWith('http://localhost:3080/b');
    expect(labels.at(-1)).toBe('Opened tab: localhost:3080');

    while (open.length < MAX_BROWSER_TABS) await browserTabs.run({ action: 'new' }, context);
    const active = pageOf(open, open.at(-1)!.id);
    const result = await browserNavigate.run({ url: 'localhost:3080/c', new_tab: true }, context);
    expect(active.navigate).toHaveBeenCalledWith('http://localhost:3080/c');
    expect(open).toHaveLength(MAX_BROWSER_TABS);
    expect(result).toMatch(/^This conversation already has 10 tabs open.*opened in the active tab instead/);
  });
});

describe('consent before disclosing an arrived imported-cookie origin', () => {
  const privateUrl = 'https://mail.example.com/inbox?token=private-token';
  const consentKey = 'browser-open-as-you:https://mail.example.com';

  it.each(['navigate', 'click', 'back'] as const)(
    'withholds a private arrival through %s before snapshotting',
    async action => {
      const page = fakePage('http://localhost:3000');
      const { context } = contextFor(page, ['mail.example.com']);
      page.events.push('private-token in an event');
      const arrive = async () => {
        page.url = privateUrl;
      };
      vi.mocked(page.navigate).mockImplementationOnce(async () => {
        await arrive();
        return { url: privateUrl, title: 'Private mailbox', status: 200 };
      });
      vi.mocked(page.click).mockImplementationOnce(async () => {
        await arrive();
        return 'Open mail';
      });
      vi.mocked(page.back).mockImplementationOnce(arrive);

      const result =
        action === 'navigate'
          ? await browserNavigate.run({ url: 'http://localhost:3000' }, context)
          : action === 'click'
            ? await browserClick.run({ ref: '1' }, context)
            : await browserBack.run({}, context);

      expect(result).toContain('https://mail.example.com');
      expect(result).not.toMatch(/private-token|Private mailbox|Typed page model/);
      expect(page.snapshot).not.toHaveBeenCalled();
      expect(page.events).toEqual([]);
      const prompt = await browserSnapshot.approval!({}, context);
      expect(prompt).toMatchObject({ key: consentKey, askInAuto: true, reasonCodes: ['signed-in-site'] });
    }
  );

  it('hides an unconsented tab title/path and gates selection and evaluation', async () => {
    const page = fakePage(privateUrl);
    const { context, labels } = contextFor(page, ['mail.example.com']);
    expect(await browserTabs.run({ action: 'list' }, context)).not.toMatch(/private-token|Home/);
    expect(await browserTabs.needsApproval!({ action: 'select', id: 1 }, context)).toBe(true);
    expect(await browserTabs.approval!({ action: 'select', id: 1 }, context)).toMatchObject({
      key: consentKey,
      reasonCodes: ['signed-in-site'],
    });
    expect(await browserTabs.run({ action: 'select', id: 1 }, context)).not.toContain('private-token');
    expect(labels.join(' ')).not.toContain('Home');
    expect(await browserEvaluate.approval!({ expression: 'document.cookie' }, context)).toMatchObject({
      key: consentKey,
      askInAuto: true,
      reasonCodes: ['signed-in-site'],
    });
    expect(await browserEvaluate.run({ expression: 'document.cookie' }, context)).not.toContain('private-token');
    expect(page.evaluate).not.toHaveBeenCalled();
  });

  it('withholds a script result if navigation completes on an unconsented origin before execution', async () => {
    const page = fakePage('http://localhost:3000');
    const { context } = contextFor(page, ['mail.example.com']);
    vi.mocked(page.evaluate).mockImplementationOnce(async () => {
      page.url = privateUrl;
      return { session: 'private-token' };
    });

    const result = await browserEvaluate.run({ expression: 'document.cookie' }, context);

    expect(result).toContain('https://mail.example.com');
    expect(result).not.toMatch(/private-token|session/);
  });

  it.each(['click', 'scroll'] as const)('withholds page-derived %s labels after a private arrival', async action => {
    const page = fakePage('http://localhost:3000');
    const { context, labels } = contextFor(page, ['mail.example.com']);
    const privateResult = async () => {
      page.url = privateUrl;
      return 'private-token';
    };
    vi.mocked(page.click).mockImplementationOnce(privateResult);
    vi.mocked(page.scroll).mockImplementationOnce(privateResult);

    const result =
      action === 'click'
        ? await browserClick.run({ ref: '1' }, context)
        : await browserScroll.run({ ref: '1' }, context);

    expect(result).not.toContain('private-token');
    expect(labels.join(' ')).not.toContain('private-token');
    expect(page.snapshot).not.toHaveBeenCalled();
  });

  it('refuses key dispatch to an unconsented origin reached after approval', async () => {
    const page = fakePage(privateUrl);
    const { context } = contextFor(page, ['mail.example.com']);
    context.approvedKey = 'browser-act:http://localhost:3000';

    expect(await browserPress.run({ key: 'Enter' }, context)).not.toContain('private-token');
    expect(page.press).not.toHaveBeenCalled();
  });

  it('withholds if the page changes origin during the snapshot', async () => {
    const page = fakePage('http://localhost:3000');
    const { context } = contextFor(page, ['mail.example.com']);
    const snapshot = await page.snapshot(100);
    vi.mocked(page.snapshot).mockClear();
    vi.mocked(page.snapshot).mockImplementationOnce(async () => {
      page.url = privateUrl;
      return { ...snapshot, url: privateUrl, title: 'Private mailbox', text: 'private-token' };
    });
    expect(await browserSnapshot.run({}, context)).not.toMatch(/private-token|Private mailbox/);
  });

  it.each([false, true])('withholds framed screenshots (frame arrives during capture: %s)', async duringCapture => {
    const page = fakePage('http://localhost:3000');
    const { context, images, media } = contextFor(page, ['mail.example.com']);
    vi.mocked(page.frameUrls).mockReturnValue(duringCapture ? [page.url] : [page.url, privateUrl]);
    vi.mocked(page.screenshot).mockImplementationOnce(async () => {
      vi.mocked(page.frameUrls).mockReturnValue([page.url, privateUrl]);
      return Buffer.from('private-token');
    });
    const result = await browserScreenshot.run({}, context);
    expect(result).toContain('https://mail.example.com');
    expect(result).not.toContain('private-token');
    expect(images).toEqual([]);
    expect(media).toEqual([]);
    expect(page.screenshot).toHaveBeenCalledTimes(duringCapture ? 1 : 0);
  });

  it('permits only the explicitly approved origin, and keeps a one-call approval distinct from always', async () => {
    const page = fakePage(privateUrl);
    const { context } = contextFor(page, ['mail.example.com']);
    context.approvedKey = consentKey;
    expect(await browserSnapshot.run({}, context)).toContain('Typed page model');
    context.approvedKey = undefined;
    expect(await browserSnapshot.needsApproval!({}, context)).toBe(true);
    context.isStanding = key => key === consentKey;
    expect(await browserSnapshot.needsApproval!({}, context)).toBe(false);
    for (const tool of [browserClick, browserEvaluate]) {
      const prompt = await tool.approval!({ ref: '1', expression: '1' }, context);
      expect(prompt.askInAuto).toBeUndefined();
      expect(prompt.askInFull).toBeUndefined();
    }
    expect(await browserSnapshot.run({}, context)).toContain('Typed page model');
    page.url = 'https://mail.example.com:444/inbox';
    expect(await browserSnapshot.run({}, context)).not.toContain('Typed page model');
  });
});
