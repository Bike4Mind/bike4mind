import { describe, expect, it } from 'vitest';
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
