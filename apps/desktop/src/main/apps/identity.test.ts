import { describe, expect, it } from 'vitest';
import { AppIdentityRegistry, type IpcCallerEvent } from './identity';
import { appId } from './__tests__/support';

const APP_ONE = appId('app-one');

function event(senderId: number, url: string, options: { subframe?: boolean; noFrame?: boolean } = {}): IpcCallerEvent {
  return {
    sender: { id: senderId },
    senderFrame: options.noFrame ? null : { url, parent: options.subframe ? { url: 'b4m-app://app-one/' } : null },
  };
}

describe('AppIdentityRegistry.resolveCaller', () => {
  const registry = new AppIdentityRegistry();
  registry.register(7, APP_ONE);

  it('resolves a mapped main frame on its own origin', () => {
    expect(registry.resolveCaller(event(7, 'b4m-app://app-one/index.html'))).toBe(APP_ONE);
  });

  it('rejects a webContents the window host did not map, whatever URL it shows', () => {
    expect(registry.resolveCaller(event(8, 'b4m-app://app-one/index.html'))).toBeNull();
  });

  it('rejects a mapped window showing another app or any other origin', () => {
    expect(registry.resolveCaller(event(7, 'b4m-app://app-two/index.html'))).toBeNull();
    expect(registry.resolveCaller(event(7, 'https://app-one.example/'))).toBeNull();
    expect(registry.resolveCaller(event(7, 'b4m-app://user@app-one/'))).toBeNull();
    expect(registry.resolveCaller(event(7, 'b4m-app://APP-ONE/'))).toBeNull();
  });

  it('rejects subframes and a missing frame', () => {
    expect(registry.resolveCaller(event(7, 'b4m-app://app-one/', { subframe: true }))).toBeNull();
    expect(registry.resolveCaller(event(7, 'b4m-app://app-one/', { noFrame: true }))).toBeNull();
  });

  it('stops resolving once the window is forgotten', () => {
    const local = new AppIdentityRegistry();
    local.register(9, APP_ONE);
    local.forget(9);
    expect(local.resolveCaller(event(9, 'b4m-app://app-one/'))).toBeNull();
    expect(local.isAppWebContents(9)).toBe(false);
  });
});
