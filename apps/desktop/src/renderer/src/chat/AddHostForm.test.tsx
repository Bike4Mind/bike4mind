// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { act } from 'react';
import type { HostInstallFailure } from '@shared/hostConnection';
import { chatBackedHostBridge, type ChatBackedHostBridge } from '../__fixtures__/chatBackedHostBridge';
import {
  allByTestId,
  byTestId,
  click,
  mountHostUi,
  settle,
  textOf,
  type MountedHostUi,
} from '../__fixtures__/mountHostUi';
import { ConnectionsSettings } from './ConnectionsSettings';

let mounted: MountedHostUi | undefined;
afterEach(async () => {
  await mounted?.unmount();
  mounted = undefined;
});

async function mountPage(bridge: ChatBackedHostBridge = chatBackedHostBridge({})) {
  mounted = await mountHostUi(<ConnectionsSettings />, bridge);
  await settle();
  return bridge;
}

const input = () => byTestId('connections-add-input') as HTMLInputElement;

/** Types as React sees typing: the native setter, then an input event. */
async function type(text: string) {
  const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  await act(async () => {
    setValue?.call(input(), text);
    input().dispatchEvent(new Event('input', { bubbles: true }));
  });
}

/** What Enter in the field does: the form's own submission. */
async function submit() {
  await act(async () => (byTestId('connections-add-form') as HTMLFormElement).requestSubmit());
  await settle();
}

const sshFailure = (stderrTail: string): HostInstallFailure => ({
  kind: 'sshFailed',
  detail: 'ssh exited with code 255',
  stderrTail,
});

describe('adding a machine by name', () => {
  it('leads the empty page, with the SSH config as the other way in', async () => {
    await mountPage();
    expect(byTestId('connections-add-form')).not.toBeNull();
    expect(textOf('connections-empty')).toMatch(/Type one above/);
    expect(byTestId('connections-suggestions')).toBeNull();
  });

  it('lists config aliases not added yet under a heading of their own', async () => {
    await mountPage(chatBackedHostBridge({ aliases: [{ alias: 'example-host', hostId: null }] }));
    expect(textOf('connections-suggestions')).toBe('From your SSH config');
    expect(allByTestId('connections-alias')).toHaveLength(1);
    expect(byTestId('connections-empty')).toBeNull();
  });

  it.each([
    ['-oProxyCommand=touch', /cannot start with "-"/],
    ['example-host;reboot', /special characters/],
    ['example host', /space/],
  ])('refuses %j in place, without asking main', async (text, message) => {
    const bridge = await mountPage();
    await type(text);
    await submit();
    expect(textOf('connections-add-input-error')).toMatch(message);
    expect(bridge.management.manualAdds).toEqual([]);
    expect(document.activeElement).toBe(input());
  });

  it('clears the inline error once the text is edited', async () => {
    await mountPage();
    await type('-p');
    await submit();
    expect(byTestId('connections-add-input-error')).not.toBeNull();
    await type('example-host');
    expect(byTestId('connections-add-input-error')).toBeNull();
  });

  it('submits on Enter and shows the test running, with a way to cancel it', async () => {
    const bridge = await mountPage();
    await type('dev@example-host:2222');
    await submit();
    expect(bridge.management.manualAdds).toEqual(['dev@example-host:2222']);
    expect(textOf('connections-add-testing')).toMatch(/Testing the connection to dev@example-host:2222/);
    expect(input().disabled).toBe(true);
    expect(byTestId('connections-add-btn')).toBeNull();
    await click('connections-add-cancel-btn');
    expect(bridge.management.manualCancels).toBe(1);
    expect(byTestId('connections-add-testing')).toBeNull();
    expect(input().value).toBe('dev@example-host:2222');
    expect(document.activeElement).toBe(input());
  });

  it('shows an add another window started', async () => {
    const bridge = await mountPage();
    bridge.management.setManualAdd({
      status: 'testing',
      input: 'other-host',
      route: { source: 'manual', target: { host: 'other-host', user: null, port: null } },
    });
    await settle();
    // A second window's add is running: this page shows it rather than starting another.
    expect(textOf('connections-add-testing')).toMatch(/other-host/);
  });

  it.each([
    ['ssh: Could not resolve hostname example-host: nodename nor servname provided', /name was not found/i],
    ['ssh: connect to host example-host port 22: Connection refused', /refused/i],
    [
      '@@@@@@@@\n@    WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!     @\nHost key verification failed.',
      /host key has changed/i,
    ],
    ['dev@example-host: Permission denied (password).', /password/i],
  ])('keeps the text and hands focus back when the test fails: %s', async (stderr, title) => {
    const bridge = await mountPage();
    await type('dev@example-host');
    await submit();
    const route = { source: 'manual', target: { host: 'example-host', user: 'dev', port: null } } as const;
    await act(async () =>
      bridge.management.setManualAdd({
        status: 'failed',
        input: 'dev@example-host',
        route,
        failure: sshFailure(stderr),
      })
    );
    expect(textOf('connections-add-failure')).toMatch(title);
    expect(byTestId('connections-add-failure-next-step')).not.toBeNull();
    expect(input().value).toBe('dev@example-host');
    expect(input().disabled).toBe(false);
    expect(document.activeElement).toBe(input());
  });

  describe('a host key nobody knows yet', () => {
    const route = { source: 'manual', target: { host: 'example-host', user: 'dev', port: 2222 } } as const;
    const hostKey = {
      host: 'example-host',
      port: 2222,
      keyType: 'ssh-ed25519',
      fingerprint: `SHA256:${'A'.repeat(43)}`,
    };

    async function pauseAtHostKey() {
      const bridge = await mountPage();
      await type('dev@example-host:2222');
      await submit();
      await act(async () =>
        bridge.management.setManualAdd({
          status: 'hostKeyConfirmation',
          input: 'dev@example-host:2222',
          route,
          hostKey,
        })
      );
      await settle();
      return bridge;
    }

    it('pauses on a dialog showing the key, and trusts nothing until Trust is clicked', async () => {
      const bridge = await pauseAtHostKey();
      expect(textOf('host-key-dialog-host')).toBe('Machine: example-host, port 2222');
      expect(textOf('host-key-dialog-key-type')).toBe('Key type: ssh-ed25519');
      expect(textOf('host-key-dialog-fingerprint')).toBe(hostKey.fingerprint);
      expect(byTestId('host-key-dialog-copy-btn')).not.toBeNull();
      expect(textOf('host-key-dialog')).toMatch(/Removing the machine forgets the key, and adding it again asks again/);
      // Enter on open must not trust: Trust is never the focused button.
      expect(document.activeElement).toBe(byTestId('host-key-dialog-cancel-btn'));
      expect(input().disabled).toBe(true);
      expect(bridge.management.hostKeyConfirms).toEqual([]);
    });

    it('cancels the add and trusts nothing when the dialog is cancelled', async () => {
      const bridge = await pauseAtHostKey();
      await click('host-key-dialog-cancel-btn');
      await settle();
      expect(bridge.management.manualCancels).toBe(1);
      expect(bridge.management.hostKeyConfirms).toEqual([]);
      expect(byTestId('host-key-dialog')).toBeNull();
      expect(input().value).toBe('dev@example-host:2222');
      expect(document.activeElement).toBe(input());
    });

    it('answers with exactly the key shown, and the add tests on', async () => {
      const bridge = await pauseAtHostKey();
      await click('host-key-dialog-trust-btn');
      await settle();
      expect(bridge.management.hostKeyConfirms).toEqual([hostKey.fingerprint]);
      expect(bridge.management.manualAdd().status).toBe('testing');
      expect(byTestId('host-key-dialog')).toBeNull();
      expect(byTestId('connections-add-testing')).not.toBeNull();
    });

    it('says what is left to do outside the app when Desktop could not read the key', async () => {
      const bridge = await mountPage();
      await type('dev@example-host:2222');
      await submit();
      await act(async () =>
        bridge.management.setManualAdd({
          status: 'failed',
          input: 'dev@example-host:2222',
          route,
          failure: {
            kind: 'hostKeyUnavailable',
            detail: 'Desktop could not read the host key to show it.',
            stderrTail: '',
          },
        })
      );
      expect(textOf('connections-add-failure-title')).toBe("Desktop could not show this machine's host key");
      expect(textOf('connections-add-failure-next-step')).toMatch(/Connect once with ssh in a terminal/);
      expect(textOf('connections-add-failure-command')).toBe('ssh -p 2222 dev@example-host');
    });

    it('says nothing was trusted when the machine then presented another key', async () => {
      const bridge = await pauseAtHostKey();
      await click('host-key-dialog-trust-btn');
      await act(async () =>
        bridge.management.setManualAdd({
          status: 'failed',
          input: 'dev@example-host:2222',
          route,
          failure: {
            kind: 'hostKeyMismatch',
            detail: 'The machine presented a different host key from the one shown, so nothing was trusted.',
            stderrTail: 'No ED25519 host key is known for [example-host]:2222 and you have requested strict checking.',
          },
        })
      );
      expect(textOf('connections-add-failure-title')).toBe('The machine presented a different host key');
      expect(textOf('connections-add-failure-message')).toMatch(/nothing was trusted/);
      expect(textOf('connections-add-failure-next-step')).toMatch(/try again/);
      expect(input().value).toBe('dev@example-host:2222');
    });

    it('refuses a changed key with no way around it in the app', async () => {
      const bridge = await mountPage();
      bridge.management.setManualAdd({ status: 'testing', input: 'dev@example-host:2222', route });
      await settle();
      bridge.management.setManualAdd({
        status: 'failed',
        input: 'dev@example-host:2222',
        route,
        failure: sshFailure('WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!\nHost key verification failed.'),
      });
      await settle();
      expect(textOf('connections-add-failure-next-step')).toMatch(/will not connect/);
      expect(textOf('connections-add-failure')).not.toMatch(/StrictHostKeyChecking|ssh-keygen -R/);
      expect(byTestId('host-key-dialog')).toBeNull();
    });
  });

  it('clears the text on success and says so', async () => {
    const bridge = await mountPage();
    await type('example-host');
    await submit();
    const route = { source: 'manual', target: { host: 'example-host', user: null, port: null } } as const;
    await act(async () =>
      bridge.management.setManualAdd({ status: 'added', input: 'example-host', hostId: 'h1', route, existing: false })
    );
    expect(textOf('connections-add-success')).toBe('Added example-host.');
    expect(input().value).toBe('');
  });

  it('shows an answer that came back before the test ever rendered', async () => {
    const bridge = await mountPage();
    await type('dev@example-host');
    const route = { source: 'manual', target: { host: 'example-host', user: 'dev', port: null } } as const;
    // Main answers at once for a host it already has: both changes land in one render.
    await act(async () => {
      bridge.management.setManualAdd({ status: 'testing', input: 'dev@example-host', route });
      bridge.management.setManualAdd({
        status: 'added',
        input: 'dev@example-host',
        hostId: 'h1',
        route,
        existing: true,
      });
    });
    expect(textOf('connections-add-success')).toBe('dev@example-host is already in your list.');
    expect(input().value).toBe('');
  });

  it('says a machine already in the list is there, rather than adding it twice', async () => {
    const bridge = await mountPage();
    await type('Example-Host');
    await submit();
    bridge.management.setManualAdd({
      status: 'added',
      input: 'Example-Host',
      hostId: 'h1',
      route: { source: 'sshConfigAlias', alias: 'example-host' },
      existing: true,
    });
    await settle();
    expect(textOf('connections-add-success')).toBe('example-host is already in your list.');
  });

  it('picks up a test still running when the page is opened again, text and all', async () => {
    const bridge = await mountPage();
    await type('dev@example-host');
    await submit();
    await mounted?.unmount();
    mounted = undefined;

    await mountPage(bridge);
    expect(input().value).toBe('dev@example-host');
    expect(byTestId('connections-add-testing')).not.toBeNull();
    const route = { source: 'manual', target: { host: 'example-host', user: 'dev', port: null } } as const;
    await act(async () =>
      bridge.management.setManualAdd({
        status: 'failed',
        input: 'dev@example-host',
        route,
        failure: sshFailure('ssh: connect to host example-host port 22: Connection refused'),
      })
    );
    expect(textOf('connections-add-failure')).toMatch(/refused/i);
  });

  it('starts over when the text is edited after an outcome', async () => {
    const bridge = await mountPage();
    await type('example-host');
    await submit();
    const route = { source: 'manual', target: { host: 'example-host', user: null, port: null } } as const;
    bridge.management.setManualAdd({
      status: 'failed',
      input: 'example-host',
      route,
      failure: sshFailure('ssh: connect to host example-host port 22: Operation timed out'),
    });
    await settle();
    expect(textOf('connections-add-failure')).toMatch(/timed out/i);
    await type('example-host2');
    expect(byTestId('connections-add-failure')).toBeNull();
    // Main keeps the outcome for any other window; this one just stops showing it.
    expect(bridge.management.manualAdd().status).toBe('failed');
  });

  it('shows a failure to a page opened later, with its text, but not an old success', async () => {
    const bridge = await mountPage();
    await mounted?.unmount();
    const route = { source: 'manual', target: { host: 'example-host', user: null, port: null } } as const;
    bridge.management.setManualAdd({
      status: 'failed',
      input: 'example-host',
      route,
      failure: sshFailure('ssh: connect to host example-host port 22: Connection refused'),
    });
    await mountPage(bridge);
    expect(input().value).toBe('example-host');
    expect(textOf('connections-add-failure')).toMatch(/refused/i);
    await mounted?.unmount();

    bridge.management.setManualAdd({ status: 'added', input: 'example-host', hostId: 'h1', route, existing: false });
    await mountPage(bridge);
    expect(byTestId('connections-add-success')).toBeNull();
    expect(input().value).toBe('');
  });
});
