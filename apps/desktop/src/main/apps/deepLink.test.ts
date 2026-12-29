import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { appIdFromDeepLink, DEEP_LINK_SCHEME, listenForAppLinks } from './deepLink';

describe('appIdFromDeepLink', () => {
  it('reads the app id from an open-app link', () => {
    expect(appIdFromDeepLink('bike4mind://open-app/my-app')).toBe('my-app');
  });

  it.each([
    '',
    'bike4mind://open-app/',
    'bike4mind://open-app/My-App',
    'bike4mind://open-app/my-app/',
    'bike4mind://open-app/my-app/extra',
    'bike4mind://open-app/my-app?run=1',
    'bike4mind://open-app/my-app#x',
    'bike4mind://open-app/my%2Dapp',
    'bike4mind://open-app/../my-app',
    'bike4mind://open-app/123',
    'bike4mind://uninstall/my-app',
    'bike4mind://user@open-app/my-app',
    'b4m-app://open-app/my-app',
    'https://open-app/my-app',
  ])('refuses %j', url => {
    expect(appIdFromDeepLink(url)).toBeNull();
  });

  // macOS only routes the scheme to Desktop if the packaged Info.plist declares it.
  it('is the scheme the package declares', () => {
    const config = readFileSync(join(__dirname, '../../../electron-builder.yml'), 'utf8');
    expect(config).toMatch(new RegExp(`protocols:\\n(.*\\n){0,3}?\\s+- ${DEEP_LINK_SCHEME}\\n`));
  });
});

describe('listenForAppLinks', () => {
  function setup() {
    const host = new EventEmitter();
    const attach = listenForAppLinks(host);
    const send = (url: string) => {
      const event = { preventDefault: vi.fn() };
      host.emit('open-url', event, url);
      return event;
    };
    return { attach, send };
  }

  it('holds links until there is something to open them, once per app', () => {
    const { attach, send } = setup();
    send('bike4mind://open-app/first');
    send('bike4mind://open-app/first');
    send('bike4mind://open-app/second');

    const open = vi.fn();
    attach(open);
    expect(open.mock.calls).toEqual([['first'], ['second']]);
  });

  it('opens a later link at once', () => {
    const { attach, send } = setup();
    const open = vi.fn();
    attach(open);

    expect(send('bike4mind://open-app/first').preventDefault).toHaveBeenCalledOnce();
    send('bike4mind://open-app/first');
    expect(open.mock.calls).toEqual([['first'], ['first']]);
  });

  it('opens nothing for a link it does not accept', () => {
    const { attach, send } = setup();
    send('bike4mind://uninstall/first');
    const open = vi.fn();
    attach(open);
    send('bike4mind://open-app/first?x');
    expect(open).not.toHaveBeenCalled();
  });
});
