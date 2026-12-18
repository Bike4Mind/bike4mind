import { describe, expect, it, vi } from 'vitest';
import { HOST_ISSUED_ID_PREFIX, hostResult, type HostRequest } from '@shared/hostProtocol';
import { ClientRequestRouter } from './ClientRequestRouter';

const PNG = { mediaType: 'image/png', base64: 'AA==' };

function peerOf(router: ClientRequestRouter) {
  const sent: HostRequest[] = [];
  const peer = router.attach(request => sent.push(request));
  peer.declare(['screenCapture']);
  return { peer, sent };
}

describe('ClientRequestRouter ids', () => {
  it('issues prefixed ids, unique across clients, and takes only answers to its own requests', async () => {
    const router = new ClientRequestRouter();
    const a = peerOf(router);
    const first = router.request('client/screen.capture', {});
    const b = peerOf(router);
    const second = router.request('client/screen.capture', {});

    const [toA] = a.sent;
    const [toB] = b.sent;
    if (!toA || !toB) throw new Error('expected one request to each client');
    expect(String(toA.id).startsWith(HOST_ISSUED_ID_PREFIX)).toBe(true);
    expect(String(toB.id).startsWith(HOST_ISSUED_ID_PREFIX)).toBe(true);
    expect(toA.id).not.toBe(toB.id);

    // A client's own numbering, and another client's request, are not this client's answers.
    expect(a.peer.receive(hostResult(1, PNG))).toBe(false);
    expect(a.peer.receive(hostResult(toB.id, PNG))).toBe(false);

    expect(a.peer.receive(hostResult(toA.id, PNG))).toBe(true);
    expect(b.peer.receive(hostResult(toB.id, PNG))).toBe(true);
    await expect(first).resolves.toEqual(PNG);
    await expect(second).resolves.toEqual(PNG);
    // Answered once: a repeat is ignored.
    expect(a.peer.receive(hostResult(toA.id, PNG))).toBe(false);
  });

  it('fails a request whose send throws as disconnected, with nothing left waiting', async () => {
    const router = new ClientRequestRouter();
    const peer = router.attach(() => {
      throw new Error('socket closed');
    });
    peer.declare(['screenCapture']);
    await expect(router.request('client/screen.capture', {})).rejects.toMatchObject({ kind: 'disconnected' });
    // A later detach finds nothing to reject.
    peer.detach();
  });

  it('honours a smaller payload cap', async () => {
    const router = new ClientRequestRouter({ maxPayloadBytes: 64 });
    const { peer, sent } = peerOf(router);
    const asked = router.request('client/screen.capture', {});
    const [request] = sent;
    if (!request) throw new Error('expected a request');
    peer.receive(hostResult(request.id, { mediaType: 'image/png', base64: 'A'.repeat(64) }));
    await expect(asked).rejects.toMatchObject({ kind: 'tooLarge' });
  });
});

describe('ClientRequestRouter rejections', () => {
  it('leaves no unhandled rejection when a request times out, its client leaves, or its send throws', async () => {
    const unhandled: unknown[] = [];
    const record = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', record);
    try {
      vi.useFakeTimers();
      const router = new ClientRequestRouter({ timeoutMs: 10 });
      const timesOut = peerOf(router);
      const timedOut = router.request('client/screen.capture', {}).catch((error: unknown) => error);
      const leaves = peerOf(router);
      const leaving = router.request('client/screen.capture', {}).catch((error: unknown) => error);
      leaves.peer.detach();
      const broken = router.attach(() => {
        throw new Error('socket closed');
      });
      broken.declare(['screenCapture']);
      const unsent = router.request('client/screen.capture', {}).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(10);
      timesOut.peer.detach();
      broken.detach();

      expect(await Promise.all([timedOut, leaving, unsent])).toEqual([
        expect.objectContaining({ kind: 'timedOut' }),
        expect.objectContaining({ kind: 'disconnected' }),
        expect.objectContaining({ kind: 'disconnected' }),
      ]);
      vi.useRealTimers();
      // Node reports an unhandled rejection after a macrotask turn.
      await new Promise(resolve => setTimeout(resolve, 10));
      expect(unhandled).toEqual([]);
    } finally {
      vi.useRealTimers();
      process.off('unhandledRejection', record);
    }
  });
});
