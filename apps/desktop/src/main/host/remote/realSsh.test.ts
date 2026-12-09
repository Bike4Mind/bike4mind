import { mkdtempSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it, type TestContext } from 'vitest';
import type { HostBridgeResponse } from '@shared/hostBridge';
import {
  HOST_PROTOCOL_VERSION,
  HostConnectError,
  HostRequestError,
  hostServesMethod,
  type GatedHostMethod,
  type HostNotification,
  type HostResult,
  type HostTransport,
} from '@shared/hostProtocol';
import { AttachmentUploader } from '../AttachmentUploader';
import { hostArtifactProvider, scriptArtifactBuilder } from './install/hostArtifact';
import { HostInstaller } from './install/HostInstaller';
import { runRemoteScript } from './install/remoteShell';
import { createProcessTransport } from './processTransport';
import { createRemoteRuntimeProvider, remoteRuntimePins } from './runtime';
import { describeSshHost, sshScriptSpec, sshSpec } from './sshCommand';
import { listSshHosts } from './sshConfig';

/**
 * Against a real machine: set B4M_E2E_SSH_ALIAS to a Host alias of ~/.ssh/config that key or agent
 * authentication reaches without a prompt (`ssh localhost` works). Skipped otherwise, and in CI.
 */
const alias = process.env.B4M_E2E_SSH_ALIAS;
/**
 * Also set B4M_E2E_SSH_INSTALL=1 to install a fresh build of this checkout on that machine. It
 * replaces whatever ~/.b4m/host holds there and stops a daemon running from it, so point it at a
 * machine (or account) used for nothing else.
 */
const install = alias !== undefined && process.env.B4M_E2E_SSH_INSTALL === '1';

describe.skipIf(!alias)('a real ssh connection', () => {
  const target = alias ?? '';

  it('lists the alias from ~/.ssh/config and resolves it with ssh -G', async () => {
    // vitest.setup gives each file its own HOME, which ssh itself ignores, so read the account's real home.
    expect((await listSshHosts({ home: userInfo().homedir })).aliases).toContain(target);
    const description = await describeSshHost(target);
    expect(description.alias).toBe(target);
    expect(description.hostname).not.toBe('');
    expect(description.port).toBeGreaterThan(0);
  });

  it('reaches b4m-host connect, or reports that it is not installed', async () => {
    const transport = await createProcessTransport(await sshSpec(target, { knownHostsFiles: [] }));
    try {
      const result = await transport.request('host/initialize', {
        clientId: 'real-ssh-e2e',
        clientName: 'real ssh e2e',
        clientVersion: '1',
        protocol: HOST_PROTOCOL_VERSION,
      });
      expect(result).toMatchObject({ hostId: expect.any(String) });
    } catch (error) {
      // ssh itself worked: the only acceptable failure is a machine without the host program.
      expect(error).toBeInstanceOf(HostConnectError);
      expect((error as HostConnectError).failure.kind).toBe('notInstalled');
    } finally {
      transport.close();
    }
  }, 60_000);
});

describe.skipIf(!install)('installing over a real ssh connection', () => {
  const target = alias ?? '';
  const version = `0.0.0-e2e.${Date.now()}`;
  const appPath = resolve(__dirname, '../../../..');

  it('installs this checkout, then connects to it', async () => {
    const artifact = await hostArtifactProvider(
      { packaged: false, appPath, build: scriptArtifactBuilder(appPath) },
      version
    )();
    const installer = new HostInstaller({
      scriptSpec: destination => sshScriptSpec(destination, { knownHostsFiles: [] }),
      // The real pinned archive from nodejs.org, cached for this run only.
      runtime: createRemoteRuntimeProvider({
        cacheDir: mkdtempSync(join(tmpdir(), 'b4m-runtime-e2e-')),
        fetch: (url, init) => fetch(url, init),
      }),
    });
    await installer.stopDaemon(target);
    const probe = await installer.probe(target);
    await installer.install(target, artifact, probe);

    const installed = await installer.probe(target);
    expect(installed).toMatchObject({
      launcher: { state: 'works', version },
      installedVersions: [version],
      launcherNode: { kind: 'pinned', nodeVersion: remoteRuntimePins.nodeVersion },
    });
    expect(installed.runtimes).toContain(remoteRuntimePins.nodeVersion);

    // The remote with no Node.js on PATH: the launcher runs on the pinned runtime alone.
    const bare = await runRemoteScript(
      await sshScriptSpec(target, { knownHostsFiles: [] }),
      'PATH=/nonexistent\nexport PATH\nexec "$HOME/.b4m/host/bin/b4m-host" version\n',
      { timeoutMs: 30_000 }
    );
    expect(bare.lines[0]).toBe(version);

    const transport = await createProcessTransport(await sshSpec(target, { knownHostsFiles: [] }));
    try {
      const result = await transport.request('host/initialize', {
        clientId: 'real-ssh-e2e',
        clientName: 'real ssh e2e',
        clientVersion: version,
        protocol: HOST_PROTOCOL_VERSION,
      });
      expect(result).toMatchObject({ hostVersion: version });
    } finally {
      transport.close();
      await installer.stopDaemon(target);
    }
  }, 300_000);
});

/**
 * The 1.4 client flows against the real host behind the alias: attachments, settings, turns and
 * resuming. Each case needs that host to speak 1.4 and be signed in; one that cannot run says why
 * and skips. Turn cases send one short prompt each, so they spend a few credits of that account.
 */
describe.skipIf(!alias)('1.4 client flows over a real ssh connection', () => {
  const target = alias ?? '';
  const TURN_TIMEOUT_MS = 120_000;

  type Host = { transport: HostTransport; info: HostResult<'host/initialize'> };

  async function connect(): Promise<Host> {
    const transport = await createProcessTransport(await sshSpec(target, { knownHostsFiles: [] }));
    const info = (await transport.request('host/initialize', {
      clientId: `real-ssh-e2e-${Date.now()}-${Math.random()}`,
      clientName: 'real ssh e2e',
      clientVersion: '1',
      protocol: HOST_PROTOCOL_VERSION,
    })) as HostResult<'host/initialize'>;
    return { transport, info };
  }

  /** A connected, signed-in host serving `methods`, or why this case cannot run here. */
  async function readyHost(methods: GatedHostMethod[]): Promise<Host | string> {
    let host: Host;
    try {
      host = await connect();
    } catch (error) {
      if (error instanceof HostConnectError && error.failure.kind === 'notInstalled') {
        return `no b4m-host on ${target}; install one (B4M_E2E_SSH_INSTALL=1) to run this case`;
      }
      throw error;
    }
    const agreed = { capabilities: host.info.capabilities, agreedMinor: host.info.protocol.minor };
    const missing = methods.filter(method => !hostServesMethod(method, agreed));
    if (missing.length > 0) {
      host.transport.close();
      return `the host on ${target} speaks ${host.info.protocol.major}.${host.info.protocol.minor} without ${missing.join(', ')}; install this checkout (B4M_E2E_SSH_INSTALL=1) to run this case`;
    }
    const { account } = (await host.transport.request('host/auth/status')) as HostResult<'host/auth/status'>;
    if (!account) {
      host.transport.close();
      return `the host on ${target} is not signed in; sign it in from Desktop's Connections settings to run this case`;
    }
    return host;
  }

  /** Runs `body` on a ready host and a fresh session there, removing both afterwards. */
  async function withSession(
    context: TestContext,
    methods: GatedHostMethod[],
    body: (host: Host, sessionId: string) => Promise<void>
  ): Promise<void> {
    const host = await readyHost(methods);
    if (typeof host === 'string') return context.skip(host);
    const created = (await host.transport.request('session/create', {})) as HostResult<'session/create'>;
    if (!created.ok) throw new Error(`session/create failed: ${created.error}`);
    const sessionId = created.session.id;
    try {
      await body(host, sessionId);
    } finally {
      await host.transport
        .request('session/delete', { sessionId, removeWorktree: false, allowDiscard: true })
        .catch(() => undefined);
      host.transport.close();
    }
  }

  /** The bridge shape AttachmentUploader takes, over a bare transport. */
  const bridge =
    (transport: HostTransport) =>
    async (method: string, params: unknown): Promise<HostBridgeResponse> => {
      try {
        return { ok: true, result: await transport.request(method, params) };
      } catch (error) {
        if (error instanceof HostRequestError) return { ok: false, error: error.toHostError() };
        throw error;
      }
    };

  type SessionEvent = { seq: number; epoch?: string; event: { type: string } };

  /** The session's events as `transport` receives them; `ended` settles at the next turn's end. */
  function watch(transport: HostTransport, sessionId: string) {
    const events: SessionEvent[] = [];
    let onEvent: () => void = () => undefined;
    const stop = transport.onNotification((notification: HostNotification) => {
      if (notification.method !== 'session/event') return;
      const params = notification.params as SessionEvent & { sessionId: string };
      if (params.sessionId !== sessionId) return;
      events.push(params);
      onEvent();
    });
    const until = (test: (event: SessionEvent) => boolean, from = 0) =>
      new Promise<SessionEvent>((resolveEvent, reject) => {
        const timer = setTimeout(() => reject(new Error('timed out waiting for a session event')), TURN_TIMEOUT_MS);
        const check = () => {
          const found = events.slice(from).find(test);
          if (!found) return;
          clearTimeout(timer);
          onEvent = () => undefined;
          resolveEvent(found);
        };
        onEvent = check;
        check();
      });
    const ended = (from = 0) => until(({ event }) => event.type === 'done' || event.type === 'error', from);
    return { events, until, ended, stop };
  }

  const PROMPT = 'Reply with the single word: ok';
  // A 1x1 transparent PNG.
  const PNG = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
    'base64'
  );

  it('pastes an image into a session and reads it back', async context => {
    await withSession(context, ['attachment/uploadBegin', 'attachment/read'], async ({ transport }, sessionId) => {
      const result = await new AttachmentUploader(null).upload({
        owner: 1,
        hostId: target,
        batchId: 'paste',
        sessionId,
        inputs: [{ source: 'bytes', name: 'pasted-image.png', mediaType: 'image/png', data: new Uint8Array(PNG) }],
        request: bridge(transport),
        // Every file these cases send is under the largest upload, so none is sent in part.
        servesTruncatedUploads: false,
        onProgress: () => undefined,
      });
      expect(result.failed).toEqual([]);
      expect(result.rejected).toEqual([]);
      const [attachment] = result.attachments;
      expect(attachment).toMatchObject({ kind: 'image', mediaType: 'image/png' });
      const { content } = (await transport.request('attachment/read', {
        sessionId,
        attachmentId: attachment.id,
      })) as HostResult<'attachment/read'>;
      expect(content).toMatch(/^data:image\/png;base64,/);
    });
  }, 60_000);

  it('attaches a 20 MiB PDF in chunks', async context => {
    await withSession(context, ['attachment/uploadBegin'], async ({ transport }, sessionId) => {
      const size = 20 * 1024 * 1024;
      const pdf = Buffer.alloc(size, 0x20);
      pdf.write('%PDF-1.4\n', 0, 'latin1');
      pdf.write('\n%%EOF\n', size - 7, 'latin1');
      const sent: number[] = [];
      const result = await new AttachmentUploader(null).upload({
        owner: 1,
        hostId: target,
        batchId: 'pdf',
        sessionId,
        inputs: [{ source: 'bytes', name: 'big.pdf', mediaType: 'application/pdf', data: new Uint8Array(pdf) }],
        request: bridge(transport),
        servesTruncatedUploads: false,
        onProgress: progress => sent.push(progress.files[0].sentBytes),
      });
      expect(result.failed).toEqual([]);
      // The host takes the bytes; whether it can read pages out of this filler is its call.
      expect(result.attachments.length + result.rejected.length).toBe(1);
      expect(Math.max(...sent)).toBe(size);
      expect(new Set(sent).size).toBeGreaterThan(20);
    });
  }, 300_000);

  it('switches the session model with session/configure', async context => {
    await withSession(context, ['session/configure'], async ({ transport }, sessionId) => {
      const { models } = (await transport.request('model/list', {})) as HostResult<'model/list'>;
      const { session } = (await transport.request('session/get', { sessionId })) as HostResult<'session/get'>;
      const other = models.models.find(model => model.id !== session?.model);
      if (!other) return context.skip(`the host on ${target} lists no second model to switch to`);
      const { summary } = (await transport.request('session/configure', {
        sessionId,
        patch: { model: other.id },
      })) as HostResult<'session/configure'>;
      expect(summary.model).toBe(other.id);
    });
  }, 60_000);

  it(
    'runs a turn to its end',
    async context => {
      await withSession(context, [], async ({ transport }, sessionId) => {
        const watcher = watch(transport, sessionId);
        await transport.request('session/subscribe', { sessionId });
        const sent = (await transport.request('turn/send', { sessionId, text: PROMPT })) as HostResult<'turn/send'>;
        expect(sent).toMatchObject({ ok: true });
        expect((await watcher.ended()).event.type).toBe('done');
        watcher.stop();
      });
    },
    TURN_TIMEOUT_MS + 30_000
  );

  it(
    'regenerates a reply under a new epoch',
    async context => {
      await withSession(context, ['turn/regenerate'], async ({ transport }, sessionId) => {
        const watcher = watch(transport, sessionId);
        await transport.request('session/subscribe', { sessionId });
        await transport.request('turn/send', { sessionId, text: PROMPT });
        const first = await watcher.ended();
        const from = watcher.events.length;
        const regenerated = (await transport.request('turn/regenerate', {
          sessionId,
        })) as HostResult<'turn/regenerate'>;
        expect(regenerated).toMatchObject({ ok: true });
        expect((await watcher.ended(from)).event.type).toBe('done');
        expect(watcher.events[from].epoch).toBeDefined();
        expect(watcher.events[from].epoch).not.toBe(first.epoch);
        watcher.stop();
      });
    },
    2 * TURN_TIMEOUT_MS + 30_000
  );

  it(
    'resumes a turn from its cursor after the connection drops mid-turn',
    async context => {
      await withSession(context, [], async ({ transport, info }, sessionId) => {
        const watcher = watch(transport, sessionId);
        const { cursor } = (await transport.request('session/subscribe', {
          sessionId,
        })) as HostResult<'session/subscribe'>;
        await transport.request('turn/send', { sessionId, text: PROMPT });
        const firstEvent = await watcher.until(() => true);
        const last = watcher.events.at(-1) ?? firstEvent;
        transport.close();
        watcher.stop();

        const second = await connect();
        expect(second.info.hostId).toBe(info.hostId);
        try {
          const resumed = watch(second.transport, sessionId);
          await second.transport.request('session/subscribe', {
            sessionId,
            after: { epoch: last.epoch ?? cursor.epoch, seq: last.seq },
          });
          expect((await resumed.ended()).event.type).toBe('done');
          const seqs = [...watcher.events, ...resumed.events].map(event => event.seq);
          // Nothing lost and nothing repeated across the cut.
          expect(seqs).toEqual(Array.from({ length: seqs.length }, (_, index) => seqs[0] + index));
          resumed.stop();
        } finally {
          await second.transport
            .request('session/delete', { sessionId, removeWorktree: false, allowDiscard: true })
            .catch(() => undefined);
          second.transport.close();
        }
      });
    },
    TURN_TIMEOUT_MS + 60_000
  );

  it(
    'shows two clients on one session the same events',
    async context => {
      await withSession(context, [], async ({ transport }, sessionId) => {
        const other = await connect();
        try {
          const mine = watch(transport, sessionId);
          const theirs = watch(other.transport, sessionId);
          await transport.request('session/subscribe', { sessionId });
          await other.transport.request('session/subscribe', { sessionId });
          await transport.request('turn/send', { sessionId, text: PROMPT });
          await Promise.all([mine.ended(), theirs.ended()]);
          expect(theirs.events.map(event => event.seq)).toEqual(mine.events.map(event => event.seq));
          expect(theirs.events.map(event => event.event.type)).toEqual(mine.events.map(event => event.event.type));
          mine.stop();
          theirs.stop();
        } finally {
          other.transport.close();
        }
      });
    },
    TURN_TIMEOUT_MS + 30_000
  );
});
