import { describe, expect, it } from 'vitest';
import { decodeMessage, encodeMessage, frameLength, type DBusMessage } from './message';
import { DBusWireError, MAX_MESSAGE_BYTES, parseSignature, WireReader, WireWriter, type DBusValue } from './wire';

const hex = (text: string) => Buffer.from(text.replace(/\s+/g, ''), 'hex');
const ascii = (text: string) => Buffer.from(text, 'ascii');

/**
 * Hello as the D-Bus specification lays it out, byte by byte: little-endian method call, serial 1,
 * header fields PATH(1,o) INTERFACE(2,s) MEMBER(3,s) DESTINATION(6,s), each struct 8-aligned,
 * the header padded to 8, no body.
 */
const HELLO_BYTES = Buffer.concat([
  hex('6c 01 00 01  00000000  01000000  6d000000'),
  hex('01 01 6f 00  15000000'),
  ascii('/org/freedesktop/DBus'),
  hex('00 0000'),
  hex('02 01 73 00  14000000'),
  ascii('org.freedesktop.DBus'),
  hex('00 000000'),
  hex('03 01 73 00  05000000'),
  ascii('Hello'),
  hex('00 0000'),
  hex('06 01 73 00  14000000'),
  ascii('org.freedesktop.DBus'),
  hex('00 000000'),
]);

/** A big-endian method return, serial 7, REPLY_SERIAL 1, SIGNATURE "s", body ":1.42". */
const BIG_ENDIAN_RETURN = Buffer.concat([
  hex('42 02 00 01  0000000a  00000007  0000000f'),
  hex('05 01 75 00  00000001'),
  hex('08 01 67 00  01 73 00'),
  hex('00'),
  hex('00000005'),
  ascii(':1.42'),
  hex('00'),
]);

const hello: DBusMessage = {
  type: 'method_call',
  serial: 1,
  path: '/org/freedesktop/DBus',
  interface: 'org.freedesktop.DBus',
  member: 'Hello',
  destination: 'org.freedesktop.DBus',
  signature: '',
  body: [],
};

/** Deterministic PRNG, so a failing fuzz case reproduces. */
function mulberry32(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Decoding either succeeds or throws DBusWireError; anything else fails the test. */
function decodeOrWireError(frame: Buffer): void {
  try {
    const length = frameLength(frame);
    if (length !== null && length === frame.length) decodeMessage(frame);
  } catch (err) {
    if (!(err instanceof DBusWireError)) throw err;
  }
}

const sampleMessages: DBusMessage[] = [
  hello,
  {
    type: 'method_call',
    serial: 9,
    destination: 'org.freedesktop.secrets',
    path: '/org/freedesktop/secrets/collection/login',
    interface: 'org.freedesktop.Secret.Collection',
    member: 'CreateItem',
    signature: 'a{sv}(oayays)b',
    body: [
      [
        ['org.freedesktop.Secret.Item.Label', { signature: 's', value: 'label' }],
        ['org.freedesktop.Secret.Item.Attributes', { signature: 'a{ss}', value: [['a', 'b']] }],
      ],
      ['/org/freedesktop/secrets/session/s1', Buffer.alloc(16, 1), Buffer.alloc(48, 2), 'application/octet-stream'],
      false,
    ],
  },
  { type: 'method_return', serial: 3, replySerial: 2, signature: 'aoao', body: [['/a/b', '/c'], []] },
  {
    type: 'error',
    serial: 4,
    replySerial: 3,
    errorName: 'org.freedesktop.Secret.Error.IsLocked',
    signature: '',
    body: [],
  },
];

describe('D-Bus message encoding', () => {
  it('encodes Hello exactly as the specification lays it out', () => {
    expect(encodeMessage(hello).toString('hex')).toBe(HELLO_BYTES.toString('hex'));
  });

  it('decodes a hand-built big-endian reply', () => {
    expect(decodeMessage(BIG_ENDIAN_RETURN)).toMatchObject({
      type: 'method_return',
      serial: 7,
      replySerial: 1,
      signature: 's',
      body: [':1.42'],
    });
  });

  it.each(sampleMessages.map(message => [message.member ?? message.type, message] as const))(
    'round-trips %s',
    (_name, message) => {
      expect(decodeMessage(encodeMessage(message))).toMatchObject(message);
    }
  );

  it('round-trips every supported type', () => {
    const values: DBusValue[] = [
      255,
      true,
      -32768,
      65535,
      -2147483648,
      4294967295,
      -(2n ** 63n),
      2n ** 64n - 1n,
      1.5,
      'h\u00e9llo',
      '/a/b_c',
      'a{sv}',
      { signature: 'ai', value: [1, 2] },
      [[1, 'x']],
    ];
    const signature = 'ybnqiuxtdsogva(is)';
    const writer = new WireWriter();
    writer.writeValues(signature, values);
    expect(new WireReader(writer.toBuffer(), true).readValues(signature)).toEqual(values);
  });
});

describe('D-Bus decoding rejects malformed input with DBusWireError', () => {
  const body = (signature: string, bytes: Buffer, littleEndian = true) =>
    new WireReader(bytes, littleEndian).readValues(signature);

  it('every truncation of a valid message', () => {
    for (const message of sampleMessages) {
      const frame = encodeMessage(message);
      for (let length = 0; length < frame.length; length++) {
        const prefix = frame.subarray(0, length);
        const total = length < 16 ? null : frameLength(prefix);
        expect(total === null || total > length).toBe(true);
        expect(() => decodeMessage(prefix)).toThrow(DBusWireError);
      }
    }
  });

  it('a header that claims more than the message cap, before any of it is buffered', () => {
    const header = Buffer.from(HELLO_BYTES.subarray(0, 16));
    header.writeUInt32LE(MAX_MESSAGE_BYTES, 4);
    expect(() => frameLength(header)).toThrow(/too large/);
    header.writeUInt32LE(0xffffffff, 4);
    expect(() => frameLength(header)).toThrow(/too large/);
  });

  it('an unknown byte order or protocol version', () => {
    const frame = Buffer.from(HELLO_BYTES);
    frame[0] = 0x58;
    expect(() => frameLength(frame)).toThrow(/byte order/);
    const versioned = Buffer.from(HELLO_BYTES);
    versioned[3] = 2;
    expect(() => frameLength(versioned)).toThrow(/version/);
  });

  it('an array longer than its cap or than the bytes present', () => {
    expect(() => body('ay', hex('00 00 10 00'))).toThrow(/array too long/);
    expect(() => body('ay', hex('08 00 00 00 01 02'))).toThrow(/truncated/);
  });

  it('non-zero padding', () => {
    expect(() => body('yu', hex('01 00 00 01 05 00 00 00'))).toThrow(/padding/);
  });

  it('a boolean other than 0 or 1', () => {
    expect(() => body('b', hex('02 00 00 00'))).toThrow(/boolean/);
  });

  it('strings that are not UTF-8, hold a NUL, or lack their terminator', () => {
    expect(() => body('s', hex('01 00 00 00 ff 00'))).toThrow(/UTF-8/);
    expect(() => body('s', hex('02 00 00 00 61 00 00'))).toThrow(/NUL/);
    expect(() => body('s', hex('01 00 00 00 61 62'))).toThrow(/NUL/);
  });

  it('an invalid object path or signature', () => {
    expect(() => body('o', hex('03 00 00 00 2f 2f 61 00'))).toThrow(/object path/);
    expect(() => body('g', hex('01 68 00'))).toThrow(/unsupported type/);
  });

  it('signatures nested too deeply or malformed', () => {
    expect(() => parseSignature(`${'a'.repeat(17)}y`)).toThrow(/deeply/);
    expect(() => parseSignature('{sv}')).toThrow(/outside an array/);
    expect(() => parseSignature('a{vs}')).toThrow(/basic/);
    expect(() => parseSignature('()')).toThrow(/empty struct/);
    expect(() => parseSignature('(i')).toThrow();
  });

  it('a message carrying unix file descriptors', () => {
    const writer = new WireWriter();
    writer.writeValues('yyyyuua(yv)', [
      0x6c,
      1,
      0,
      1,
      0,
      1,
      [
        [1, { signature: 'o', value: '/a' }],
        [3, { signature: 's', value: 'M' }],
        [9, { signature: 'u', value: 1 }],
      ],
    ]);
    writer.align(8);
    expect(() => decodeMessage(writer.toBuffer())).toThrow(/unix fds/);
  });

  it('a method call without its required fields', () => {
    const writer = new WireWriter();
    writer.writeValues('yyyyuua(yv)', [0x6c, 1, 0, 1, 0, 1, [[1, { signature: 'o', value: '/a' }]]]);
    writer.align(8);
    expect(() => decodeMessage(writer.toBuffer())).toThrow(/member/);
  });

  it('random single-byte corruption of valid messages (fuzz)', () => {
    const random = mulberry32(0x5eed);
    for (let round = 0; round < 3000; round++) {
      const frame = Buffer.from(encodeMessage(sampleMessages[round % sampleMessages.length] as DBusMessage));
      const flips = 1 + Math.floor(random() * 3);
      for (let i = 0; i < flips; i++) frame[Math.floor(random() * frame.length)] = Math.floor(random() * 256);
      decodeOrWireError(frame);
    }
  });

  it('random frames with a plausible fixed header (fuzz)', () => {
    const random = mulberry32(0xd8b5);
    for (let round = 0; round < 3000; round++) {
      const length = 16 + Math.floor(random() * 240);
      const frame = Buffer.alloc(length);
      for (let i = 0; i < length; i++) frame[i] = Math.floor(random() * 256);
      frame[0] = random() < 0.5 ? 0x6c : 0x42;
      frame[1] = 1 + Math.floor(random() * 4);
      frame[3] = 1;
      decodeOrWireError(frame);
    }
  });
});
