import { describe, expect, it } from 'vitest';
import {
  clientControlMessage,
  hostControlMessage,
  parseControl,
  prefixChannel,
  readSubprotocolOffer,
  splitChannel,
} from './protocol.ts';

const json = (value: unknown) => Buffer.from(JSON.stringify(value));
const HOST_ID = '2f1c7a52-8f0e-4a3b-9c55-0d6c1e2b3a49';

describe('channel prefix', () => {
  it('round-trips the channel id and payload', () => {
    const payload = Buffer.from('ciphertext');
    const framed = prefixChannel(0xfeed_beef, payload);
    expect(framed.length).toBe(payload.length + 4);
    expect(framed.subarray(0, 4)).toEqual(Buffer.from([0xfe, 0xed, 0xbe, 0xef]));
    expect(splitChannel(framed)).toEqual({ ch: 0xfeed_beef, payload });
  });

  it('accepts an empty payload and refuses a frame shorter than the prefix', () => {
    expect(splitChannel(Buffer.from([0, 0, 0, 1]))).toEqual({ ch: 1, payload: Buffer.alloc(0) });
    expect(splitChannel(Buffer.from([0, 0, 1]))).toBeUndefined();
  });
});

describe('control messages', () => {
  it('parses each host message', () => {
    expect(parseControl(hostControlMessage, json({ t: 'ping' }))).toEqual({ t: 'ping' });
    expect(parseControl(hostControlMessage, json({ t: 'reauth', ticket: 'x.y.z' }))).toEqual({
      t: 'reauth',
      ticket: 'x.y.z',
    });
    expect(parseControl(hostControlMessage, json({ t: 'close', ch: 3, code: 4403 }))).toEqual({
      t: 'close',
      ch: 3,
      code: 4403,
    });
  });

  it.each([
    ['a client-only type', { t: 'presence', hostIds: [] }],
    ['channel 0', { t: 'close', ch: 0 }],
    ['a channel id past uint32', { t: 'close', ch: 2 ** 32 }],
    ['a reserved close code', { t: 'close', ch: 1, code: 1006 }],
    ['an extra field', { t: 'ping', at: 1 }],
  ])('refuses a host message with %s', (_label, message) => {
    expect(parseControl(hostControlMessage, json(message))).toBeUndefined();
  });

  it('parses presence and refuses non-uuid host ids', () => {
    expect(parseControl(clientControlMessage, json({ t: 'presence', hostIds: [HOST_ID] }))).toEqual({
      t: 'presence',
      hostIds: [HOST_ID],
    });
    expect(parseControl(clientControlMessage, json({ t: 'presence', hostIds: ['x'] }))).toBeUndefined();
    expect(parseControl(clientControlMessage, json({ t: 'close', ch: 1 }))).toBeUndefined();
  });

  it('refuses invalid JSON', () => {
    expect(parseControl(clientControlMessage, Buffer.from('{'))).toBeUndefined();
  });
});

describe('readSubprotocolOffer', () => {
  it('reads the ticket when the relay subprotocol is offered', () => {
    expect(readSubprotocolOffer('b4m-relay.v1, ticket.a.b.c')).toEqual({ ticket: 'a.b.c' });
    expect(readSubprotocolOffer('ticket.a.b.c,b4m-relay.v1')).toEqual({ ticket: 'a.b.c' });
  });

  it.each([
    ['nothing', undefined],
    ['no relay subprotocol', 'ticket.a.b.c'],
    ['no ticket', 'b4m-relay.v1'],
    ['an empty ticket', 'b4m-relay.v1, ticket.'],
    ['two tickets', 'b4m-relay.v1, ticket.a.b.c, ticket.d.e.f'],
  ])('refuses an offer with %s', (_label, header) => {
    expect(readSubprotocolOffer(header)).toBeUndefined();
  });
});
