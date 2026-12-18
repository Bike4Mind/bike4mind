import { describe, expect, it } from 'vitest';
import type { HostEntry } from '@shared/hostConnection';
import { LOCAL_HOST_ID } from '@shared/hostBridge';
import { fakeHostInfo } from '../__fixtures__/chatBackedHostBridge';
import { sessionCapabilities } from './sessionCapabilities';

const remote = (capabilities: string[], connected = true, agreedMinor?: number): HostEntry => {
  const info = fakeHostInfo('devbox', capabilities);
  return {
    hostId: 'devbox',
    label: 'Devbox',
    kind: 'remote',
    state: connected
      ? {
          status: 'connected',
          info: agreedMinor === undefined ? info : { ...info, protocol: { ...info.protocol, minor: agreedMinor } },
          latencyMs: 1,
        }
      : { status: 'offline', reason: 'unreachable', lastSeenAt: null },
  };
};

const REVISION_CAPABILITIES = ['attachments', 'sessionSettings', 'turnRevision'];

describe('sessionCapabilities', () => {
  it('offers everything for a local session, stamped or not', () => {
    const all = {
      desktopChat: true,
      terminal: true,
      browser: true,
      models: true,
      loops: true,
      queue: true,
      attachments: true,
      sessionSettings: true,
      turnRevision: true,
      sessionActions: true,
      skills: true,
      background: true,
    };
    expect(sessionCapabilities({}, [])).toEqual(all);
    expect(sessionCapabilities({ hostId: LOCAL_HOST_ID }, [])).toEqual(all);
    expect(sessionCapabilities(null, [])).toEqual(all);
  });

  it('turns off every control without a protocol path for a remote session', () => {
    const capabilities = sessionCapabilities({ hostId: 'devbox' }, [
      remote(['terminals', 'browserTools', 'localModels']),
    ]);
    expect(capabilities).toEqual({
      desktopChat: false,
      terminal: false,
      browser: false,
      models: false,
      loops: false,
      queue: false,
      attachments: false,
      sessionSettings: false,
      turnRevision: false,
      sessionActions: false,
      skills: false,
      background: false,
    });
  });

  it('offers attachments, session settings and turn revision on a 1.4 host that advertises them', () => {
    expect(sessionCapabilities({ hostId: 'devbox' }, [remote(REVISION_CAPABILITIES, true, 4)])).toMatchObject({
      attachments: true,
      sessionSettings: true,
      turnRevision: true,
    });
    expect(sessionCapabilities({ hostId: 'devbox' }, [remote(['attachments'], true, 4)])).toMatchObject({
      attachments: true,
      sessionSettings: false,
      turnRevision: false,
    });
  });

  // A 1.3 host may name a capability it shares with 1.4, but agreeing on minor 3 means it has none of these methods.
  it('hides them on a host that agreed on 1.3, whatever it advertises', () => {
    expect(sessionCapabilities({ hostId: 'devbox' }, [remote(REVISION_CAPABILITIES, true, 3)])).toMatchObject({
      attachments: false,
      sessionSettings: false,
      turnRevision: false,
    });
    expect(sessionCapabilities({ hostId: 'devbox' }, [remote(REVISION_CAPABILITIES, false, 4)])).toMatchObject({
      attachments: false,
      sessionSettings: false,
      turnRevision: false,
    });
  });

  it('offers the session actions on a remote host only with the capability at 1.6 or later', () => {
    const offered = (entry: HostEntry) => sessionCapabilities({ hostId: 'devbox' }, [entry]).sessionActions;
    expect(offered(remote(['sessionActions']))).toBe(true);
    expect(offered(remote([]))).toBe(false);
    expect(offered(remote(['sessionActions'], true, 5))).toBe(false);
    expect(offered(remote(['sessionActions'], false))).toBe(false);
  });

  it('offers the background task controls on a remote host only with the capability at 1.6 or later', () => {
    const offered = (entry: HostEntry) => sessionCapabilities({ hostId: 'devbox' }, [entry]).background;
    expect(offered(remote(['backgroundControl']))).toBe(true);
    // `backgroundProcesses` is advertised by every host and only means background/stop.
    expect(offered(remote(['backgroundProcesses']))).toBe(false);
    expect(offered(remote(['backgroundControl'], true, 5))).toBe(false);
    expect(offered(remote(['backgroundControl'], false))).toBe(false);
  });

  it('offers loops on a remote host only with the capability at 1.6 or later', () => {
    const offered = (entry: HostEntry) => sessionCapabilities({ hostId: 'devbox' }, [entry]).loops;
    expect(offered(remote(['loops']))).toBe(true);
    expect(offered(remote(['loops'], true, 5))).toBe(false);
    expect(offered(remote(['loops'], false))).toBe(false);
    expect(offered(remote(['queue']))).toBe(false);
  });

  it('offers the skill picker on a remote host only with the capability at 1.6 or later', () => {
    const offered = (entry: HostEntry) => sessionCapabilities({ hostId: 'devbox' }, [entry]).skills;
    expect(offered(remote(['skills']))).toBe(true);
    expect(offered(remote([]))).toBe(false);
    expect(offered(remote(['skills'], true, 5))).toBe(false);
    expect(offered(remote(['skills'], false))).toBe(false);
  });

  it('offers the queue only when the remote host advertises it and is connected', () => {
    expect(sessionCapabilities({ hostId: 'devbox' }, [remote(['queue'])]).queue).toBe(true);
    expect(sessionCapabilities({ hostId: 'devbox' }, [remote(['queue'], false)]).queue).toBe(false);
    expect(sessionCapabilities({ hostId: 'unknown' }, []).queue).toBe(false);
  });
});
