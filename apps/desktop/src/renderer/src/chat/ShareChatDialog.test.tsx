// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { CssVarsProvider } from '@mui/joy/styles';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatImportOrigin } from '@shared/claudeImport';
import type { DesktopApi } from '@shared/ipc';
import { desktopTheme } from '../theme';
import { ShareChatDialog, type ShareChatDialogProps } from './ShareChatDialog';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
window.matchMedia ??= ((query: string) => ({
  matches: false,
  media: query,
  onchange: null,
  addListener() {},
  removeListener() {},
  addEventListener() {},
  removeEventListener() {},
  dispatchEvent: () => false,
})) as typeof window.matchMedia;
// Joy's modal reads every ancestor's computed style; jsdom has no layout, so the inline style will do.
window.getComputedStyle = ((element: Element) => (element as HTMLElement).style) as typeof getComputedStyle;

const origin = (forkedAt?: string): ChatImportOrigin => ({
  kind: 'b4m-web',
  sourceId: 'nb1',
  importedAt: 'x',
  sourceUpdatedAt: 'x',
  ...(forkedAt ? { forkedAt } : {}),
});

type ChatShareApi = DesktopApi['chatShare'];
let api: { [K in keyof ChatShareApi]: ReturnType<typeof vi.fn> };
let root: Root | undefined;
let host: HTMLElement;

beforeEach(() => {
  api = {
    getInfo: vi.fn(async () => ({ ok: true, isOwner: true, policy: null })),
    createLink: vi.fn(async () => ({ ok: true, link: 'https://web.test/invite/abc' })),
    invite: vi.fn(async () => ({ ok: true, invited: 2 })),
    turnOffLinks: vi.fn(async () => ({ ok: true, outcome: 'off' })),
    openOnWeb: vi.fn(async () => undefined),
  };
  (window as unknown as { b4m: { chatShare: typeof api } }).b4m = { chatShare: api };
  Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => true });
});

afterEach(async () => {
  await act(async () => root?.unmount());
  host.remove();
});

const query = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const element = (id: string) => {
  const found = query(id);
  if (!found) throw new Error(`Missing ${id}`);
  return found;
};
const click = async (id: string) => act(async () => element(id).click());
// The dialog focuses its primary button a frame after it opens.
const nextFrame = () => act(async () => new Promise(resolve => requestAnimationFrame(() => resolve(undefined))));

async function render(props: Partial<ShareChatDialogProps> = {}) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () =>
    root!.render(
      <CssVarsProvider theme={desktopTheme}>
        <ShareChatDialog
          session={{ id: 's1', title: 'Q3 launch checklist', importOrigin: origin() }}
          onClose={vi.fn()}
          {...props}
        />
      </CssVarsProvider>
    )
  );
}

async function type(id: string, value: string) {
  const input = element(id) as HTMLInputElement;
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    setter.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

describe('ShareChatDialog', () => {
  it('creates a link, focuses Copy, and offers Turn off links to the owner', async () => {
    await render();
    expect(document.body.textContent).toContain('Share "Q3 launch checklist"');
    expect(document.body.textContent).toContain('Links keep working until you turn them off.');
    await click('share-chat-create-link-btn');
    expect(api.createLink).toHaveBeenCalledWith('s1');
    expect(element('share-chat-link').textContent).toBe('https://web.test/invite/abc');
    expect(document.activeElement).toBe(element('share-chat-copy-btn'));
    expect(query('share-chat-turn-off-btn')).not.toBeNull();
  });

  it('offers the owner Turn off links on a fresh open, before any link is made here', async () => {
    await render();
    expect(query('share-chat-create-link-btn')).not.toBeNull();
    expect(element('share-chat-turn-off-btn').hasAttribute('disabled')).toBe(false);
  });

  it('keeps Turn off links from a chat the user does not own', async () => {
    api.getInfo.mockResolvedValue({ ok: true, isOwner: false, policy: null });
    await render();
    expect(document.body.textContent).toContain("Links don't expire.");
    expect(query('share-chat-turn-off-btn')).toBeNull();
    await click('share-chat-create-link-btn');
    expect(query('share-chat-turn-off-btn')).toBeNull();
  });

  it('turns links off after the confirmation', async () => {
    await render();
    await click('share-chat-create-link-btn');
    await click('share-chat-turn-off-btn');
    await click('share-chat-turn-off-confirm-btn');
    expect(api.turnOffLinks).toHaveBeenCalledWith('s1');
    expect(element('share-chat-link-notice').textContent).toBe('Links to this chat no longer work.');
    expect(query('share-chat-create-link-btn')).not.toBeNull();
  });

  it('runs Create link and Turn off links one at a time', async () => {
    let finishCreate: (value: { ok: true; link: string }) => void = () => {};
    api.createLink.mockImplementationOnce(() => new Promise(resolve => (finishCreate = resolve)));
    await render();
    await click('share-chat-create-link-btn');
    expect(element('share-chat-turn-off-btn').hasAttribute('disabled')).toBe(true);
    await act(async () => finishCreate({ ok: true, link: 'https://web.test/invite/abc' }));
    expect(element('share-chat-turn-off-btn').hasAttribute('disabled')).toBe(false);

    let finishTurnOff: (value: { ok: true; outcome: 'off' }) => void = () => {};
    api.turnOffLinks.mockImplementationOnce(() => new Promise(resolve => (finishTurnOff = resolve)));
    await click('share-chat-turn-off-btn');
    await click('share-chat-turn-off-confirm-btn');
    expect(element('share-chat-turn-off-btn').hasAttribute('disabled')).toBe(true);
    await act(async () => finishTurnOff({ ok: true, outcome: 'off' }));
    expect(api.createLink).toHaveBeenCalledTimes(1);
    expect(element('share-chat-link-notice').textContent).toBe('Links to this chat no longer work.');
    expect(query('share-chat-link')).toBeNull();
  });

  it('keeps Create link disabled while turning links off', async () => {
    let finishTurnOff: (value: { ok: true; outcome: 'off' }) => void = () => {};
    api.turnOffLinks.mockImplementationOnce(() => new Promise(resolve => (finishTurnOff = resolve)));
    await render();
    await click('share-chat-turn-off-btn');
    await click('share-chat-turn-off-confirm-btn');
    expect(element('share-chat-create-link-btn').hasAttribute('disabled')).toBe(true);
    await act(async () => finishTurnOff({ ok: true, outcome: 'off' }));
    expect(element('share-chat-create-link-btn').hasAttribute('disabled')).toBe(false);
  });

  it("reports the server's recipient count, and a failure in the server's words or the network copy", async () => {
    await render();
    await type('share-chat-invite-input', 'sam@example.com, lee');
    await click('share-chat-invite-btn');
    expect(api.invite).toHaveBeenCalledWith({ sessionId: 's1', recipients: ['sam@example.com', 'lee'] });
    expect(element('share-chat-invite-notice').textContent).toBe('Invited 2 people.');

    api.invite.mockResolvedValueOnce({ ok: false, error: '"nobody@" is not an email address.', network: false });
    await type('share-chat-invite-input', 'nobody@');
    await click('share-chat-invite-btn');
    expect(element('share-chat-invite-notice').textContent).toBe('"nobody@" is not an email address.');
    await type('share-chat-invite-input', '');
    expect(query('share-chat-invite-notice')).toBeNull();

    api.createLink.mockResolvedValueOnce({ ok: false, error: 'x', network: true });
    await click('share-chat-create-link-btn');
    expect(element('share-chat-link-notice').textContent).toBe(
      'Could not create a link. Check your connection and try again.'
    );
  });

  it('disables links and names the allowed domains under an organization policy', async () => {
    api.getInfo.mockResolvedValue({
      ok: true,
      isOwner: true,
      policy: { allowPublicLinks: false, allowExternalSharing: false, allowedDomains: ['example.com'] },
    });
    await render();
    expect(query('share-chat-links-blocked')).not.toBeNull();
    expect(element('share-chat-create-link-btn').hasAttribute('disabled')).toBe(true);
    expect(element('share-chat-turn-off-btn').hasAttribute('disabled')).toBe(false);
    expect(element('share-chat-invite-note').textContent).toBe(
      'Only organization members and recipients at example.com can receive this share.'
    );
  });

  it('disables links when the organization keeps shares inside it, as web does', async () => {
    api.getInfo.mockResolvedValue({
      ok: true,
      isOwner: true,
      policy: { allowPublicLinks: true, allowExternalSharing: false, allowedDomains: [] },
    });
    await render();
    expect(element('share-chat-create-link-btn').hasAttribute('disabled')).toBe(true);
    expect(element('share-chat-invite-note').textContent).toBe('Only organization members can receive this share.');
  });

  it('starts on Create link, and leaves no request stuck when main throws', async () => {
    api.createLink.mockRejectedValueOnce(new Error('main exploded'));
    await render();
    await nextFrame();
    expect(document.activeElement).toBe(element('share-chat-create-link-btn'));
    await click('share-chat-create-link-btn');
    expect(element('share-chat-link-notice').textContent).toBe('main exploded');
    expect(element('share-chat-done-btn').hasAttribute('disabled')).toBe(false);
  });

  it('disables sharing while offline', async () => {
    Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => false });
    await render();
    expect(query('share-chat-offline')).not.toBeNull();
    expect(element('share-chat-create-link-btn').hasAttribute('disabled')).toBe(true);
    expect(element('share-chat-invite-btn').hasAttribute('disabled')).toBe(true);
    expect(element('share-chat-turn-off-btn').hasAttribute('disabled')).toBe(true);
  });

  it("offers a copy's web original before sharing it", async () => {
    await render({ session: { id: 's1', title: 'Q3 (local copy)', importOrigin: origin('2026-12-01') } });
    expect(element('share-chat-dialog').dataset.shareView).toBe('copy');
    expect(query('share-chat-create-link-btn')).toBeNull();
    await click('share-chat-original-btn');
    expect(element('share-chat-dialog').dataset.shareView).toBe('share');
    expect(api.getInfo).toHaveBeenCalledWith('s1');
  });

  it('explains a chat on this computer and hands over to Export or Settings', async () => {
    const onExport = vi.fn();
    const onTurnOnWebSync = vi.fn();
    const onClose = vi.fn();
    await render({ session: { id: 's2', title: 'Trip ideas' }, onExport, onTurnOnWebSync, onClose });
    expect(api.getInfo).not.toHaveBeenCalled();
    await nextFrame();
    expect(document.activeElement).toBe(element('share-chat-export-btn'));
    expect(document.body.textContent).toContain('With web sync on, new chats are saved on Bike4Mind');
    await click('share-chat-web-sync-btn');
    expect(onTurnOnWebSync).toHaveBeenCalled();
    await click('share-chat-export-btn');
    expect(onClose).toHaveBeenCalled();
    expect(onExport).toHaveBeenCalled();
  });

  it('leaves Turn on web sync out once sync is on', async () => {
    await render({ session: { id: 's2', title: 'Trip ideas' }, onExport: vi.fn() });
    expect(query('share-chat-web-sync-btn')).toBeNull();
    expect(document.body.textContent).not.toContain('With web sync on');
  });
});
