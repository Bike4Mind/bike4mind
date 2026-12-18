/**
 * The subset of the D-Bus wire format the Secret Service key store needs
 * (https://dbus.freedesktop.org/doc/dbus-specification.html#message-protocol-marshaling).
 * Every read is bounds-checked against caps far below the specification's own limits, padding
 * must be zero, and any violation throws {@link DBusWireError}; nothing allocates from a length
 * the peer sent before that length is checked. Unix file descriptors (`h`) are refused.
 */

export class DBusWireError extends Error {
  override readonly name = 'DBusWireError';
}

/** Whole message cap. The specification allows 128 MiB; the largest reply we expect is a few KiB. */
export const MAX_MESSAGE_BYTES = 256 * 1024;
/** Per-array cap. The specification allows 64 MiB. */
export const MAX_ARRAY_BYTES = 64 * 1024;
const MAX_SIGNATURE_LENGTH = 255;
/** Containers nested inside one another, variants included. The specification allows 64. */
const MAX_DEPTH = 16;

export type DBusVariant = { readonly signature: string; readonly value: DBusValue };
/**
 * `y n q i u d` are numbers, `x t` bigints, `s o g` strings, `ay` a Buffer, other arrays and
 * structs are arrays, and a dict entry is a two-element array.
 */
export type DBusValue = number | bigint | boolean | string | Buffer | DBusVariant | readonly DBusValue[];

type BasicCode = 'y' | 'b' | 'n' | 'q' | 'i' | 'u' | 'x' | 't' | 'd' | 's' | 'o' | 'g';
type TypeNode =
  | { kind: 'basic'; code: BasicCode }
  | { kind: 'variant' }
  | { kind: 'array'; element: TypeNode }
  | { kind: 'struct'; fields: TypeNode[] }
  | { kind: 'dict-entry'; key: TypeNode; value: TypeNode };

const BASIC_CODES = new Set<string>(['y', 'b', 'n', 'q', 'i', 'u', 'x', 't', 'd', 's', 'o', 'g']);
const OBJECT_PATH = /^\/$|^(\/[A-Za-z0-9_]+)+$/;

export function isVariant(value: unknown): value is DBusVariant {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    !Buffer.isBuffer(value) &&
    typeof (value as { signature?: unknown }).signature === 'string' &&
    'value' in value
  );
}

/** Parses a signature into its complete types, or throws. */
export function parseSignature(signature: string): TypeNode[] {
  if (signature.length > MAX_SIGNATURE_LENGTH) throw new DBusWireError('signature too long');
  const types: TypeNode[] = [];
  let position = 0;

  const parseOne = (depth: number, inArray: boolean): TypeNode => {
    if (depth > MAX_DEPTH) throw new DBusWireError('signature nested too deeply');
    const code = signature[position++];
    if (code === undefined) throw new DBusWireError('signature ends early');
    if (BASIC_CODES.has(code)) return { kind: 'basic', code: code as BasicCode };
    if (code === 'v') return { kind: 'variant' };
    if (code === 'a') return { kind: 'array', element: parseOne(depth + 1, true) };
    if (code === '(') {
      const fields: TypeNode[] = [];
      while (signature[position] !== ')') {
        if (position >= signature.length) throw new DBusWireError('unclosed struct');
        fields.push(parseOne(depth + 1, false));
      }
      position++;
      if (fields.length === 0) throw new DBusWireError('empty struct');
      return { kind: 'struct', fields };
    }
    if (code === '{') {
      if (!inArray) throw new DBusWireError('dict entry outside an array');
      const key = parseOne(depth + 1, false);
      if (key.kind !== 'basic') throw new DBusWireError('dict key must be a basic type');
      const value = parseOne(depth + 1, false);
      if (signature[position++] !== '}') throw new DBusWireError('dict entry must hold exactly two types');
      return { kind: 'dict-entry', key, value };
    }
    throw new DBusWireError('unsupported type code in signature');
  };

  while (position < signature.length) types.push(parseOne(0, false));
  return types;
}

function alignmentOf(type: TypeNode): number {
  switch (type.kind) {
    case 'variant':
      return 1;
    case 'array':
      return 4;
    case 'struct':
    case 'dict-entry':
      return 8;
    case 'basic':
      switch (type.code) {
        case 'y':
        case 'g':
          return 1;
        case 'n':
        case 'q':
          return 2;
        case 'x':
        case 't':
        case 'd':
          return 8;
        default:
          return 4;
      }
  }
}

/** Little-endian writer; offsets are relative to the start of the message part it writes. */
export class WireWriter {
  private buffer = Buffer.alloc(256);
  private length = 0;

  constructor(private readonly limit: number = MAX_MESSAGE_BYTES) {}

  get offset(): number {
    return this.length;
  }

  toBuffer(): Buffer {
    return Buffer.from(this.buffer.subarray(0, this.length));
  }

  align(boundary: number): void {
    const padding = (boundary - (this.length % boundary)) % boundary;
    this.reserve(padding);
    this.buffer.fill(0, this.length, this.length + padding);
    this.length += padding;
  }

  writeValues(signature: string, values: readonly DBusValue[]): void {
    const types = parseSignature(signature);
    if (types.length !== values.length) throw new DBusWireError('value count does not match the signature');
    types.forEach((type, index) => this.write(type, values[index] as DBusValue, 0));
  }

  writeByte(value: number): void {
    this.reserve(1);
    this.buffer.writeUInt8(value, this.length);
    this.length += 1;
  }

  writeUint32(value: number): void {
    this.align(4);
    this.reserve(4);
    this.buffer.writeUInt32LE(value, this.length);
    this.length += 4;
  }

  /** Overwrites a u32 already written, for lengths known only afterwards. */
  patchUint32(at: number, value: number): void {
    this.buffer.writeUInt32LE(value, at);
  }

  private write(type: TypeNode, value: DBusValue, depth: number): void {
    if (depth > MAX_DEPTH) throw new DBusWireError('value nested too deeply');
    switch (type.kind) {
      case 'basic':
        return this.writeBasic(type.code, value);
      case 'variant': {
        if (!isVariant(value)) throw new DBusWireError('expected a variant');
        const inner = parseSignature(value.signature);
        if (inner.length !== 1) throw new DBusWireError('a variant holds exactly one type');
        this.writeSignature(value.signature);
        return this.write(inner[0] as TypeNode, value.value, depth + 1);
      }
      case 'array': {
        if (type.element.kind === 'basic' && type.element.code === 'y') {
          if (!Buffer.isBuffer(value)) throw new DBusWireError('expected a Buffer for ay');
          if (value.length > MAX_ARRAY_BYTES) throw new DBusWireError('array too long');
          this.writeUint32(value.length);
          this.writeBytes(value);
          return;
        }
        if (!Array.isArray(value)) throw new DBusWireError('expected an array');
        this.writeUint32(0);
        const lengthAt = this.length - 4;
        this.align(alignmentOf(type.element));
        const start = this.length;
        for (const element of value as readonly DBusValue[]) this.write(type.element, element, depth + 1);
        const bytes = this.length - start;
        if (bytes > MAX_ARRAY_BYTES) throw new DBusWireError('array too long');
        this.patchUint32(lengthAt, bytes);
        return;
      }
      case 'struct':
      case 'dict-entry': {
        const fields = type.kind === 'struct' ? type.fields : [type.key, type.value];
        if (!Array.isArray(value) || value.length !== fields.length) {
          throw new DBusWireError('struct value does not match its fields');
        }
        this.align(8);
        fields.forEach((field, index) =>
          this.write(field, (value as readonly DBusValue[])[index] as DBusValue, depth + 1)
        );
        return;
      }
    }
  }

  private writeBasic(code: BasicCode, value: DBusValue): void {
    switch (code) {
      case 'y':
        return this.writeByte(expectInteger(value, 0, 0xff));
      case 'b':
        if (typeof value !== 'boolean') throw new DBusWireError('expected a boolean');
        return this.writeUint32(value ? 1 : 0);
      case 'n':
        return this.writeFixed(2, expectInteger(value, -0x8000, 0x7fff), (b, v, o) => b.writeInt16LE(v, o));
      case 'q':
        return this.writeFixed(2, expectInteger(value, 0, 0xffff), (b, v, o) => b.writeUInt16LE(v, o));
      case 'i':
        return this.writeFixed(4, expectInteger(value, -0x80000000, 0x7fffffff), (b, v, o) => b.writeInt32LE(v, o));
      case 'u':
        return this.writeUint32(expectInteger(value, 0, 0xffffffff));
      case 'x':
      case 't': {
        if (typeof value !== 'bigint') throw new DBusWireError('expected a bigint');
        this.align(8);
        this.reserve(8);
        if (code === 'x') this.buffer.writeBigInt64LE(value, this.length);
        else this.buffer.writeBigUInt64LE(value, this.length);
        this.length += 8;
        return;
      }
      case 'd':
        if (typeof value !== 'number') throw new DBusWireError('expected a number');
        return this.writeFixed(8, value, (b, v, o) => b.writeDoubleLE(v, o));
      case 's':
      case 'o': {
        if (typeof value !== 'string') throw new DBusWireError('expected a string');
        if (code === 'o' && !OBJECT_PATH.test(value)) throw new DBusWireError('invalid object path');
        if (value.includes('\0')) throw new DBusWireError('string contains NUL');
        const bytes = Buffer.from(value, 'utf8');
        this.writeUint32(bytes.length);
        this.writeBytes(bytes);
        this.writeByte(0);
        return;
      }
      case 'g':
        if (typeof value !== 'string') throw new DBusWireError('expected a signature');
        return this.writeSignature(value);
    }
  }

  private writeSignature(signature: string): void {
    parseSignature(signature);
    this.writeByte(signature.length);
    this.writeBytes(Buffer.from(signature, 'ascii'));
    this.writeByte(0);
  }

  private writeFixed(size: number, value: number, put: (buffer: Buffer, value: number, offset: number) => void): void {
    this.align(size);
    this.reserve(size);
    put(this.buffer, value, this.length);
    this.length += size;
  }

  private writeBytes(bytes: Buffer): void {
    this.reserve(bytes.length);
    bytes.copy(this.buffer, this.length);
    this.length += bytes.length;
  }

  private reserve(bytes: number): void {
    const needed = this.length + bytes;
    if (needed > this.limit) throw new DBusWireError('message too large');
    if (needed <= this.buffer.length) return;
    const next = Buffer.alloc(Math.min(this.limit, Math.max(needed, this.buffer.length * 2)));
    this.buffer.copy(next, 0, 0, this.length);
    this.buffer = next;
  }
}

function expectInteger(value: DBusValue, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new DBusWireError('integer out of range');
  }
  return value;
}

const utf8 = new TextDecoder('utf-8', { fatal: true });

/** Bounds-checked reader over `buffer[start, end)`; alignment is relative to `start`. */
export class WireReader {
  private position: number;

  constructor(
    private readonly buffer: Buffer,
    private readonly littleEndian: boolean,
    private readonly start = 0,
    private readonly end = buffer.length
  ) {
    if (start < 0 || end > buffer.length || start > end) throw new DBusWireError('reader range out of bounds');
    this.position = start;
  }

  get offset(): number {
    return this.position - this.start;
  }

  get remaining(): number {
    return this.end - this.position;
  }

  readValues(signature: string): DBusValue[] {
    return parseSignature(signature).map(type => this.read(type, 0));
  }

  align(boundary: number): void {
    const padding = (boundary - (this.offset % boundary)) % boundary;
    this.need(padding);
    for (let i = 0; i < padding; i++) {
      if (this.buffer[this.position + i] !== 0) throw new DBusWireError('non-zero padding');
    }
    this.position += padding;
  }

  readByte(): number {
    this.need(1);
    return this.buffer.readUInt8(this.position++);
  }

  readUint32(): number {
    this.align(4);
    this.need(4);
    const value = this.littleEndian ? this.buffer.readUInt32LE(this.position) : this.buffer.readUInt32BE(this.position);
    this.position += 4;
    return value;
  }

  private read(type: TypeNode, depth: number): DBusValue {
    if (depth > MAX_DEPTH) throw new DBusWireError('value nested too deeply');
    switch (type.kind) {
      case 'basic':
        return this.readBasic(type.code);
      case 'variant': {
        const signature = this.readSignature();
        const inner = parseSignature(signature);
        if (inner.length !== 1) throw new DBusWireError('a variant holds exactly one type');
        return { signature, value: this.read(inner[0] as TypeNode, depth + 1) };
      }
      case 'array': {
        const bytes = this.readUint32();
        if (bytes > MAX_ARRAY_BYTES) throw new DBusWireError('array too long');
        this.align(alignmentOf(type.element));
        this.need(bytes);
        const stop = this.position + bytes;
        if (type.element.kind === 'basic' && type.element.code === 'y') {
          const copy = Buffer.from(this.buffer.subarray(this.position, stop));
          this.position = stop;
          return copy;
        }
        const elements: DBusValue[] = [];
        while (this.position < stop) elements.push(this.read(type.element, depth + 1));
        if (this.position !== stop) throw new DBusWireError('array element overruns the array');
        return elements;
      }
      case 'struct':
      case 'dict-entry': {
        this.align(8);
        const fields = type.kind === 'struct' ? type.fields : [type.key, type.value];
        return fields.map(field => this.read(field, depth + 1));
      }
    }
  }

  private readBasic(code: BasicCode): DBusValue {
    switch (code) {
      case 'y':
        return this.readByte();
      case 'b': {
        const value = this.readUint32();
        if (value > 1) throw new DBusWireError('boolean is neither 0 nor 1');
        return value === 1;
      }
      case 'n':
        return this.readFixed(2, (b, o, le) => (le ? b.readInt16LE(o) : b.readInt16BE(o)));
      case 'q':
        return this.readFixed(2, (b, o, le) => (le ? b.readUInt16LE(o) : b.readUInt16BE(o)));
      case 'i':
        return this.readFixed(4, (b, o, le) => (le ? b.readInt32LE(o) : b.readInt32BE(o)));
      case 'u':
        return this.readUint32();
      case 'x':
      case 't': {
        this.align(8);
        this.need(8);
        const at = this.position;
        this.position += 8;
        if (code === 'x') return this.littleEndian ? this.buffer.readBigInt64LE(at) : this.buffer.readBigInt64BE(at);
        return this.littleEndian ? this.buffer.readBigUInt64LE(at) : this.buffer.readBigUInt64BE(at);
      }
      case 'd':
        return this.readFixed(8, (b, o, le) => (le ? b.readDoubleLE(o) : b.readDoubleBE(o)));
      case 's':
      case 'o': {
        const length = this.readUint32();
        if (length > this.remaining - 1) throw new DBusWireError('string overruns the message');
        const value = this.decodeText(length);
        if (code === 'o' && !OBJECT_PATH.test(value)) throw new DBusWireError('invalid object path');
        return value;
      }
      case 'g':
        return this.readSignature();
    }
  }

  private readSignature(): string {
    const length = this.readByte();
    if (length > this.remaining - 1) throw new DBusWireError('signature overruns the message');
    const signature = this.decodeText(length);
    parseSignature(signature);
    return signature;
  }

  /** `length` bytes of UTF-8 followed by a NUL, with no NUL inside. */
  private decodeText(length: number): string {
    this.need(length + 1);
    const bytes = this.buffer.subarray(this.position, this.position + length);
    if (bytes.includes(0) || this.buffer[this.position + length] !== 0) {
      throw new DBusWireError('string is not NUL-terminated exactly once');
    }
    let text: string;
    try {
      text = utf8.decode(bytes);
    } catch {
      throw new DBusWireError('string is not valid UTF-8');
    }
    this.position += length + 1;
    return text;
  }

  private readFixed(size: number, get: (buffer: Buffer, offset: number, littleEndian: boolean) => number): number {
    this.align(size);
    this.need(size);
    const value = get(this.buffer, this.position, this.littleEndian);
    this.position += size;
    return value;
  }

  private need(bytes: number): void {
    if (bytes < 0 || bytes > this.remaining) throw new DBusWireError('message truncated');
  }
}
