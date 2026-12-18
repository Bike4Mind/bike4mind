import {
  DBusWireError,
  isVariant,
  MAX_ARRAY_BYTES,
  MAX_MESSAGE_BYTES,
  WireReader,
  WireWriter,
  type DBusValue,
} from './wire';

export type MessageType = 'method_call' | 'method_return' | 'error' | 'signal';

export type DBusMessage = {
  type: MessageType;
  serial: number;
  /** 0x1 NO_REPLY_EXPECTED, 0x2 NO_AUTO_START. */
  flags?: number;
  path?: string;
  interface?: string;
  member?: string;
  errorName?: string;
  replySerial?: number;
  destination?: string;
  sender?: string;
  /** Empty when the body is empty. */
  signature: string;
  body: readonly DBusValue[];
};

const LITTLE_ENDIAN = 0x6c; // 'l'
const BIG_ENDIAN = 0x42; // 'B'
const PROTOCOL_VERSION = 1;
const FIXED_HEADER_BYTES = 16;

const TYPE_CODES: Record<MessageType, number> = { method_call: 1, method_return: 2, error: 3, signal: 4 };
const TYPES_BY_CODE = new Map<number, MessageType>(
  Object.entries(TYPE_CODES).map(([name, code]) => [code, name as MessageType])
);

/** Header field codes and the one type each must carry. */
const FIELDS = {
  path: { code: 1, signature: 'o' },
  interface: { code: 2, signature: 's' },
  member: { code: 3, signature: 's' },
  errorName: { code: 4, signature: 's' },
  replySerial: { code: 5, signature: 'u' },
  destination: { code: 6, signature: 's' },
  sender: { code: 7, signature: 's' },
  signature: { code: 8, signature: 'g' },
} as const;
const UNIX_FDS_FIELD = 9;
type FieldName = keyof typeof FIELDS;
const FIELDS_BY_CODE = new Map<number, FieldName>(
  (Object.keys(FIELDS) as FieldName[]).map(name => [FIELDS[name].code, name])
);

const REQUIRED_FIELDS: Record<MessageType, FieldName[]> = {
  method_call: ['path', 'member'],
  method_return: ['replySerial'],
  error: ['errorName', 'replySerial'],
  signal: ['path', 'interface', 'member'],
};

/** Encodes a message little-endian. Throws {@link DBusWireError} on a value that does not fit. */
export function encodeMessage(message: DBusMessage): Buffer {
  if (!Number.isInteger(message.serial) || message.serial < 1 || message.serial > 0xffffffff) {
    throw new DBusWireError('serial out of range');
  }
  const body = new WireWriter();
  body.writeValues(message.signature, message.body);
  const bodyBytes = body.toBuffer();

  const fields: DBusValue[] = [];
  for (const name of Object.keys(FIELDS) as FieldName[]) {
    const value = name === 'signature' ? (message.signature === '' ? undefined : message.signature) : message[name];
    if (value === undefined) continue;
    fields.push([FIELDS[name].code, { signature: FIELDS[name].signature, value }]);
  }

  const header = new WireWriter();
  header.writeByte(LITTLE_ENDIAN);
  header.writeByte(TYPE_CODES[message.type]);
  header.writeByte(message.flags ?? 0);
  header.writeByte(PROTOCOL_VERSION);
  header.writeUint32(bodyBytes.length);
  header.writeUint32(message.serial);
  header.writeValues('a(yv)', [fields]);
  header.align(8);
  const headerBytes = header.toBuffer();
  if (headerBytes.length + bodyBytes.length > MAX_MESSAGE_BYTES) throw new DBusWireError('message too large');
  return Buffer.concat([headerBytes, bodyBytes]);
}

/**
 * The total byte length of the message starting `buffer`, or null until its fixed header has
 * arrived. Throws on a header no valid message could have, so a reader never waits for, or
 * buffers, more than {@link MAX_MESSAGE_BYTES}.
 */
export function frameLength(buffer: Buffer): number | null {
  if (buffer.length < FIXED_HEADER_BYTES) return null;
  const endian = buffer[0];
  if (endian !== LITTLE_ENDIAN && endian !== BIG_ENDIAN) throw new DBusWireError('unknown byte order');
  if (buffer[3] !== PROTOCOL_VERSION) throw new DBusWireError('unsupported protocol version');
  const littleEndian = endian === LITTLE_ENDIAN;
  const read = (at: number) => (littleEndian ? buffer.readUInt32LE(at) : buffer.readUInt32BE(at));
  const bodyLength = read(4);
  const fieldsLength = read(12);
  if (fieldsLength > MAX_ARRAY_BYTES || bodyLength > MAX_MESSAGE_BYTES) throw new DBusWireError('message too large');
  const headerLength = Math.ceil((FIXED_HEADER_BYTES + fieldsLength) / 8) * 8;
  const total = headerLength + bodyLength;
  if (total > MAX_MESSAGE_BYTES) throw new DBusWireError('message too large');
  return total;
}

/** Decodes exactly one whole message; throws {@link DBusWireError} on anything malformed. */
export function decodeMessage(buffer: Buffer): DBusMessage {
  const total = frameLength(buffer);
  if (total === null || total !== buffer.length) throw new DBusWireError('not exactly one message');
  const littleEndian = buffer[0] === LITTLE_ENDIAN;
  const type = TYPES_BY_CODE.get(buffer[1] as number);
  if (!type) throw new DBusWireError('unknown message type');
  const flags = buffer[2] as number;

  const header = new WireReader(buffer, littleEndian);
  header.readByte();
  header.readByte();
  header.readByte();
  header.readByte();
  const bodyLength = header.readUint32();
  const serial = header.readUint32();
  if (serial === 0) throw new DBusWireError('serial must not be zero');
  const [rawFields] = header.readValues('a(yv)');
  header.align(8);
  if (header.remaining !== bodyLength) throw new DBusWireError('body length does not match the frame');

  const message: DBusMessage = { type, serial, flags, signature: '', body: [] };
  const seen = new Set<number>();
  for (const field of rawFields as readonly DBusValue[]) {
    const [code, variant] = field as readonly [number, DBusValue];
    if (seen.has(code)) throw new DBusWireError('duplicate header field');
    seen.add(code);
    if (!isVariant(variant)) throw new DBusWireError('header field is not a variant');
    if (code === UNIX_FDS_FIELD) {
      if (variant.signature !== 'u' || variant.value !== 0) throw new DBusWireError('unix fds are not accepted');
      continue;
    }
    const name = FIELDS_BY_CODE.get(code);
    if (!name) continue; // Unknown fields must be ignored.
    if (variant.signature !== FIELDS[name].signature)
      throw new DBusWireError(`header field ${name} has the wrong type`);
    if (name === 'replySerial') message.replySerial = variant.value as number;
    else if (name === 'signature') message.signature = variant.value as string;
    else message[name] = variant.value as string;
  }
  for (const name of REQUIRED_FIELDS[type]) {
    const present = name === 'replySerial' ? message.replySerial !== undefined : message[name] !== undefined;
    if (!present) throw new DBusWireError(`${type} lacks its ${name} field`);
  }
  if (bodyLength > 0 && message.signature === '') throw new DBusWireError('body without a signature');

  const bodyStart = buffer.length - bodyLength;
  const body = new WireReader(buffer, littleEndian, bodyStart, buffer.length);
  message.body = body.readValues(message.signature);
  if (body.remaining !== 0) throw new DBusWireError('body has trailing bytes');
  return message;
}
