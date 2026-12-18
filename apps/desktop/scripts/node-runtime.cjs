// The Node.js runtime Desktop ships for its local host daemon: one official nodejs.org build per
// platform/arch the release builds, pinned in node-runtime.json (the only place the version and
// hashes live). before-pack.cjs calls prepareNodeRuntime for the platform/arch electron-builder is
// packing; it extracts `node` (or `node.exe`) and Node's LICENSE into out/node-runtime/<os>-<arch>,
// which electron-builder.yml copies into the app's resources as `node-runtime/`. after-pack.cjs
// then checks the copy landed and is built for that arch. On macOS, mac-sign.cjs gives the binary
// its own entitlements (build/entitlements.node.plist) when the app is signed.
//
// Provenance is proven once, against the pinned archive hash, when the archive is loaded. Signing
// rewrites the binary afterwards (Windows signs each extraResources .exe as it is copied, macOS
// signs after afterPack), so nothing after packing compares bytes with the extracted copy. The host
// manifest's `node` entry carries both hashes: `archiveSha256`, the pinned upstream archive, and
// `binarySha256`, the binary as shipped, which recordShippedNodeRuntime writes once it is final.
//
// A target without a pin fails packaging: an app built for it would have no runtime to start its
// local host with, and nothing else would notice.

const { Buffer } = require('node:buffer');
const { createHash } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { closeSync, createWriteStream, mkdirSync, openSync, readFileSync, readSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } =
  require('node:fs');
const { homedir } = require('node:os');
const { basename, isAbsolute, join, resolve } = require('node:path');
const { Readable, Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { URL } = require('node:url');
const { crc32, gunzipSync, inflateRawSync } = require('node:zlib');

const APP_DIR = resolve(__dirname, '..');
const PINS_FILE = join(APP_DIR, 'node-runtime.json');
const OUTPUT_ROOT = join(APP_DIR, 'out', 'node-runtime');
/** The directory under the app's resources that holds the runtime (electron-builder.yml `extraResources`). */
const RESOURCE_DIR = 'node-runtime';
const LICENSE_FILE = 'LICENSE';
const MANIFEST_PATH = ['host', 'manifest.json'];
const CACHE_ENV = 'B4M_NODE_RUNTIME_CACHE';
const DOWNLOAD_TIMEOUT_MS = 15 * 60 * 1000;

/**
 * Every platform/arch a pin may name: how nodejs.org names its build, the archive it ships, and the
 * header field values that identify the binary inside. Keys are `<electron platform>-<arch>`.
 */
const TARGETS = {
  'darwin-arm64': { dist: 'darwin-arm64', archive: 'tar.gz', format: 'macho', machine: 0x0100000c },
  'darwin-x64': { dist: 'darwin-x64', archive: 'tar.gz', format: 'macho', machine: 0x01000007 },
  'linux-x64': { dist: 'linux-x64', archive: 'tar.gz', format: 'elf', machine: 62 },
  'linux-arm64': { dist: 'linux-arm64', archive: 'tar.gz', format: 'elf', machine: 183 },
  'win32-x64': { dist: 'win-x64', archive: 'zip', format: 'pe', machine: 0x8664 },
  'win32-arm64': { dist: 'win-arm64', archive: 'zip', format: 'pe', machine: 0xaa64 },
};

/** electron-builder's platform keys (the `${os}` macro), by Electron platform name. */
const BUILDER_OS = { darwin: 'mac', linux: 'linux', win32: 'win' };

// The local host needs Node 24 or later (see the host's own engine check).
const MIN_NODE_MAJOR = 24;
const NODE_VERSION_PATTERN = /^([0-9]+)\.[0-9]+\.[0-9]+$/;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;

function binaryName(key) {
  return key.startsWith('win32-') ? 'node.exe' : 'node';
}

/** The archive URL nodejs.org publishes `version` for `key` at; a pin must name exactly this. */
function officialUrl(version, key) {
  const { dist, archive } = TARGETS[key];
  return `https://nodejs.org/dist/v${version}/node-v${version}-${dist}.${archive}`;
}

/**
 * Parses and checks node-runtime.json's contents. `targets` are the builds Desktop packages;
 * `remoteOnlyTargets` are builds only the remote-host installer downloads (src/main/host/remote/runtime).
 * Packaging reads `targets` alone, so a remote-only pin never ships in an installer and never makes
 * an unpinned installer target packageable. Both sections are checked here so a bad hash fails
 * this suite whichever section it is in.
 */
function parsePins(raw) {
  const fail = reason => {
    throw new Error(`node-runtime.json: ${reason}`);
  };
  if (typeof raw !== 'object' || raw === null) fail('not an object');
  const { version, targets, remoteOnlyTargets = {} } = raw;
  const major = typeof version === 'string' ? NODE_VERSION_PATTERN.exec(version) : null;
  if (!major) fail(`version ${JSON.stringify(version)} is not x.y.z`);
  if (Number(major[1]) < MIN_NODE_MAJOR) fail(`version ${version} is older than Node ${MIN_NODE_MAJOR}`);
  if (typeof targets !== 'object' || targets === null || Object.keys(targets).length === 0) fail('no targets');
  if (typeof remoteOnlyTargets !== 'object' || remoteOnlyTargets === null) fail('remoteOnlyTargets is not an object');
  const checkPin = (key, pin) => {
    if (!Object.hasOwn(TARGETS, key)) fail(`unknown target ${JSON.stringify(key)}`);
    if (typeof pin !== 'object' || pin === null) fail(`${key} is not an object`);
    if (pin.url !== officialUrl(version, key)) fail(`${key} url must be ${officialUrl(version, key)}`);
    if (typeof pin.sha256 !== 'string' || !SHA256_PATTERN.test(pin.sha256)) fail(`${key} sha256 is not a hex SHA-256`);
  };
  for (const [key, pin] of Object.entries(targets)) checkPin(key, pin);
  for (const [key, pin] of Object.entries(remoteOnlyTargets)) {
    checkPin(key, pin);
    if (Object.hasOwn(targets, key)) fail(`${key} is in both targets and remoteOnlyTargets`);
    if (TARGETS[key].archive !== 'tar.gz') fail(`${key} is remote-only, so it must be a tar.gz build`);
  }
  return { version, targets, remoteOnlyTargets };
}

function loadPins(file = PINS_FILE) {
  return parsePins(JSON.parse(readFileSync(file, 'utf8')));
}

/** The pin for `key`, or an error naming what is pinned. */
function requirePin(pins, key) {
  const pin = Object.hasOwn(pins.targets, key) ? pins.targets[key] : undefined;
  if (pin === undefined) {
    throw new Error(
      `No Node runtime is pinned for ${key} in node-runtime.json (pinned: ${Object.keys(pins.targets).join(', ')}). ` +
        'Packaging it would ship an app whose local host cannot start; pin it or drop the target.'
    );
  }
  return pin;
}

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

function cacheRoot(env = process.env) {
  const configured = env[CACHE_ENV];
  if (configured === undefined || configured === '') return join(homedir(), '.cache', 'b4m-desktop', 'node-runtime');
  if (!isAbsolute(configured)) throw new Error(`${CACHE_ENV} must be an absolute path`);
  return configured;
}

/** Streams `url` into `destination`, which appears only once its hash is `expected`. */
async function httpDownload(url, destination, expected) {
  const partial = `${destination}.${process.pid}.partial`;
  const response = await fetch(url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
  if (!response.ok || response.body === null) throw new Error(`Downloading ${url} failed: HTTP ${response.status}`);
  const hash = createHash('sha256');
  const hashing = new Transform({
    transform(chunk, _encoding, callback) {
      hash.update(chunk);
      callback(null, chunk);
    },
  });
  try {
    await pipeline(Readable.fromWeb(response.body), hashing, createWriteStream(partial));
    const actual = hash.digest('hex');
    if (actual !== expected) throw new Error(`${url} has SHA-256 ${actual}, but node-runtime.json pins ${expected}`);
    renameSync(partial, destination);
  } finally {
    rmSync(partial, { force: true });
  }
}

/**
 * The pinned archive's bytes, from the cache (keyed by its hash) or downloaded into it. The hash is
 * checked on every read, so a corrupted or tampered cache fails packaging rather than shipping.
 */
async function loadArchive(pin, { cacheDir = cacheRoot(), download = httpDownload } = {}) {
  const directory = join(cacheDir, pin.sha256);
  const file = join(directory, basename(new URL(pin.url).pathname));
  let downloaded = false;
  if (!statSync(file, { throwIfNoEntry: false })) {
    mkdirSync(directory, { recursive: true });
    await download(pin.url, file, pin.sha256);
    downloaded = true;
  }
  const archive = readFileSync(file);
  const actual = sha256(archive);
  if (actual !== pin.sha256) {
    throw new Error(`${file} has SHA-256 ${actual}, but node-runtime.json pins ${pin.sha256}; delete it to download again`);
  }
  return { archive, downloaded };
}

function cString(buffer, start, length) {
  const field = buffer.subarray(start, start + length);
  const end = field.indexOf(0);
  return field.toString('utf8', 0, end === -1 ? field.length : end);
}

function tarNumber(header, start, length) {
  if (header[start] & 0x80) throw new Error('tar: base-256 sizes are not supported');
  const text = cString(header, start, length).trim();
  if (!/^[0-7]*$/.test(text)) throw new Error(`tar: bad number ${JSON.stringify(text)}`);
  return text === '' ? 0 : parseInt(text, 8);
}

/** The `path` record of a pax extended header, if it has one. */
function paxPath(body) {
  let offset = 0;
  while (offset < body.length) {
    const space = body.indexOf(0x20, offset);
    if (space === -1) break;
    const length = Number(body.toString('ascii', offset, space));
    if (!Number.isInteger(length) || length <= 0) throw new Error('tar: bad pax record');
    const record = body.toString('utf8', space + 1, offset + length - 1);
    if (record.startsWith('path=')) return record.slice('path='.length);
    offset += length;
  }
  return undefined;
}

/**
 * The regular files named in `wanted` from an uncompressed tar archive (ustar, with the pax and GNU
 * long-name extensions), keyed by path. A wanted name that appears twice or is not a regular file
 * is an error.
 */
function readTarMembers(tar, wanted) {
  const found = new Map();
  let offset = 0;
  let pendingName;
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every(byte => byte === 0)) break;
    let checksum = 0;
    for (let index = 0; index < 512; index++) checksum += index >= 148 && index < 156 ? 0x20 : header[index];
    if (checksum !== tarNumber(header, 148, 8)) throw new Error('tar: header checksum mismatch');
    const size = tarNumber(header, 124, 12);
    const type = header[156] === 0 ? '0' : String.fromCharCode(header[156]);
    const bodyStart = offset + 512;
    if (bodyStart + size > tar.length) throw new Error('tar: archive is truncated');
    const body = tar.subarray(bodyStart, bodyStart + size);
    offset = bodyStart + Math.ceil(size / 512) * 512;
    if (type === 'L') {
      pendingName = cString(body, 0, body.length);
      continue;
    }
    if (type === 'x') {
      pendingName = paxPath(body) ?? pendingName;
      continue;
    }
    if (type === 'g') continue;
    const prefix = cString(header, 345, 155);
    const name = pendingName ?? (prefix === '' ? cString(header, 0, 100) : `${prefix}/${cString(header, 0, 100)}`);
    pendingName = undefined;
    if (!wanted.has(name)) continue;
    if (type !== '0' && type !== '7') throw new Error(`${name} in the archive is not a regular file`);
    if (found.has(name)) throw new Error(`${name} appears twice in the archive`);
    found.set(name, Buffer.from(body));
  }
  return found;
}

const ZIP_END = 0x06054b50;
const ZIP_CENTRAL = 0x02014b50;
const ZIP_LOCAL = 0x04034b50;

/** The files named in `wanted` from a zip archive (stored or deflated, no zip64), keyed by path. */
function readZipMembers(zip, wanted) {
  let end = -1;
  for (let index = zip.length - 22; index >= Math.max(0, zip.length - 22 - 0xffff); index--) {
    if (zip.readUInt32LE(index) === ZIP_END) {
      end = index;
      break;
    }
  }
  if (end === -1) throw new Error('zip: no end of central directory');
  const count = zip.readUInt16LE(end + 10);
  let offset = zip.readUInt32LE(end + 16);
  if (count === 0xffff || offset === 0xffffffff) throw new Error('zip: zip64 archives are not supported');
  const found = new Map();
  for (let entry = 0; entry < count; entry++) {
    if (zip.readUInt32LE(offset) !== ZIP_CENTRAL) throw new Error('zip: bad central directory');
    const flags = zip.readUInt16LE(offset + 8);
    const method = zip.readUInt16LE(offset + 10);
    const crc = zip.readUInt32LE(offset + 16);
    const compressedSize = zip.readUInt32LE(offset + 20);
    const size = zip.readUInt32LE(offset + 24);
    const nameLength = zip.readUInt16LE(offset + 28);
    const local = zip.readUInt32LE(offset + 42);
    const name = zip.toString('utf8', offset + 46, offset + 46 + nameLength);
    offset += 46 + nameLength + zip.readUInt16LE(offset + 30) + zip.readUInt16LE(offset + 32);
    if (!wanted.has(name)) continue;
    if (found.has(name)) throw new Error(`${name} appears twice in the archive`);
    if (flags & 0x1) throw new Error(`${name} in the archive is encrypted`);
    if (zip.readUInt32LE(local) !== ZIP_LOCAL) throw new Error(`zip: bad local header for ${name}`);
    const dataStart = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
    const raw = zip.subarray(dataStart, dataStart + compressedSize);
    if (raw.length !== compressedSize) throw new Error('zip: archive is truncated');
    let data;
    if (method === 0) data = Buffer.from(raw);
    else if (method === 8) data = inflateRawSync(raw);
    else throw new Error(`${name} in the archive uses unsupported compression ${method}`);
    if (data.length !== size || crc32(data) !== crc) throw new Error(`${name} in the archive is corrupt`);
    found.set(name, data);
  }
  return found;
}

/** Where a pinned build keeps the files Desktop ships, inside its archive. */
function archiveMembers(version, key) {
  const root = `node-v${version}-${TARGETS[key].dist}`;
  const binary = key.startsWith('win32-') ? `${root}/node.exe` : `${root}/bin/node`;
  return { binary, license: `${root}/LICENSE` };
}

/**
 * Writes the runtime for `key` from its verified `archive` into `outDir`, which ends up holding the
 * binary and LICENSE and nothing else.
 */
function extractRuntime(archive, { version, key, outDir }) {
  const members = archiveMembers(version, key);
  const wanted = new Set([members.binary, members.license]);
  const found =
    TARGETS[key].archive === 'zip' ? readZipMembers(archive, wanted) : readTarMembers(gunzipSync(archive), wanted);
  for (const name of wanted) {
    if (!found.has(name)) throw new Error(`${name} is missing from the Node ${version} archive for ${key}`);
  }
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, binaryName(key)), found.get(members.binary), { mode: 0o755 });
  writeFileSync(join(outDir, LICENSE_FILE), found.get(members.license), { mode: 0o644 });
}

/** The pin key and electron-builder directory name for a pack context. */
function packTarget(context, archName, outputRoot = OUTPUT_ROOT) {
  const os = BUILDER_OS[context.electronPlatformName];
  return {
    key: `${context.electronPlatformName}-${archName}`,
    outDir: join(outputRoot, `${os ?? context.electronPlatformName}-${archName}`),
  };
}

function archNameOf(context) {
  // electron-builder's Arch enum; the numeric value is what pack contexts carry.
  const { Arch } = require('electron-builder');
  const name = Arch[context.arch];
  if (typeof name !== 'string') throw new Error(`Unknown electron-builder arch ${JSON.stringify(context.arch)}`);
  return name;
}

/**
 * The beforePack step: puts the pinned runtime for the platform/arch being packed where
 * electron-builder.yml picks it up, and returns the host manifest's `node` entry for it.
 */
async function prepareNodeRuntime(
  context,
  { pins = loadPins(), archName = archNameOf(context), outputRoot = OUTPUT_ROOT, ...archiveOptions } = {}
) {
  const started = Date.now();
  const { key, outDir } = packTarget(context, archName, outputRoot);
  const pin = requirePin(pins, key);
  const { archive, downloaded } = await loadArchive(pin, archiveOptions);
  extractRuntime(archive, { version: pins.version, key, outDir });
  const seconds = ((Date.now() - started) / 1000).toFixed(1);
  console.log(`  - Node ${pins.version} runtime for ${key} ${downloaded ? 'downloaded' : 'from cache'}, extracted in ${seconds}s`);
  return {
    version: pins.version,
    platform: key,
    archiveSha256: pin.sha256,
    // As extracted; recordShippedNodeRuntime replaces it once signing has had its turn.
    binarySha256: sha256(readFileSync(join(outDir, binaryName(key)))),
  };
}

function readHead(path, position, length) {
  const buffer = Buffer.alloc(length);
  const handle = openSync(path, 'r');
  try {
    return buffer.subarray(0, readSync(handle, buffer, 0, length, position));
  } finally {
    closeSync(handle);
  }
}

/** The executable format and machine field of `path`, read from its header. */
function binaryMachine(path) {
  const head = readHead(path, 0, 64);
  if (head.length >= 8 && head.readUInt32LE(0) === 0xfeedfacf) return { format: 'macho', machine: head.readUInt32LE(4) };
  if (head.length >= 20 && head.readUInt32BE(0) === 0x7f454c46) return { format: 'elf', machine: head.readUInt16LE(18) };
  if (head.length >= 64 && head.toString('ascii', 0, 2) === 'MZ') {
    const pe = readHead(path, head.readUInt32LE(0x3c), 6);
    if (pe.length === 6 && pe.readUInt32LE(0) === 0x00004550) return { format: 'pe', machine: pe.readUInt16LE(4) };
  }
  return { format: 'unknown', machine: -1 };
}

/** The app's resources directory inside a packed app. */
function resourcesDirOf(context) {
  return context.electronPlatformName === 'darwin'
    ? join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`, 'Contents', 'Resources')
    : join(context.appOutDir, 'resources');
}

/**
 * The version the packed binary reports, or null when this machine cannot run it. Only the
 * platform/arch packaging runs on is tried; the binary's header check covers the rest.
 */
function runnableVersion(binary, key) {
  if (key !== `${process.platform}-${process.arch}`) return null;
  const env = { ...process.env };
  delete env.NODE_OPTIONS;
  return execFileSync(binary, ['--version'], { encoding: 'utf8', env, timeout: 30_000, windowsHide: true }).trim();
}

function readManifest(resourcesDir) {
  const path = join(resourcesDir, ...MANIFEST_PATH);
  return { path, manifest: JSON.parse(readFileSync(path, 'utf8')) };
}

/**
 * The afterPack step: the packed app must hold exactly the runtime for its own platform/arch, and
 * its host manifest must name that runtime. electron-builder only warns when an extraResources
 * source is missing, so this is what turns a missing runtime into a failed build. It checks only
 * what signing cannot change: the file set, the executable format and machine, and the version.
 */
function verifyPackedNodeRuntime(
  context,
  { pins = loadPins(), archName = archNameOf(context), readVersion = runnableVersion } = {}
) {
  const { key } = packTarget(context, archName);
  const pin = requirePin(pins, key);
  const resourcesDir = resourcesDirOf(context);
  const runtimeDir = join(resourcesDir, RESOURCE_DIR);
  const expected = [binaryName(key), LICENSE_FILE].sort();
  const present = (statSync(runtimeDir, { throwIfNoEntry: false }) ? readdirSync(runtimeDir) : []).sort();
  if (present.join('\n') !== expected.join('\n')) {
    throw new Error(`${runtimeDir} must hold exactly ${expected.join(' and ')}, found [${present.join(', ')}]`);
  }
  const binary = join(runtimeDir, binaryName(key));
  const { format, machine } = binaryMachine(binary);
  if (format !== TARGETS[key].format || machine !== TARGETS[key].machine) {
    throw new Error(`${binary} is not a ${key} executable (${format}, machine 0x${machine.toString(16)})`);
  }
  const reported = readVersion(binary, key);
  if (reported !== null && reported !== `v${pins.version}`) {
    throw new Error(`${binary} reports ${reported}, not v${pins.version}`);
  }
  const { node } = readManifest(resourcesDir).manifest;
  if (node?.platform !== key || node?.version !== pins.version || node?.archiveSha256 !== pin.sha256) {
    throw new Error(`The host manifest in ${resourcesDir} does not name the ${key} runtime (node: ${JSON.stringify(node)})`);
  }
}

/** The hash of the runtime binary packed in `resourcesDir`, and the manifest's record of it. */
function shippedNodeRuntime(resourcesDir) {
  const { path, manifest } = readManifest(resourcesDir);
  const key = manifest.node?.platform;
  if (typeof key !== 'string' || !Object.hasOwn(TARGETS, key)) {
    throw new Error(`${path} names no packed Node runtime (node: ${JSON.stringify(manifest.node)})`);
  }
  const actual = sha256(readFileSync(join(resourcesDir, RESOURCE_DIR, binaryName(key))));
  return { path, manifest, actual, recorded: manifest.node.binarySha256 };
}

/**
 * Writes the hash of the runtime binary as it now is into the packed host manifest
 * (`node.binarySha256`). Call it once nothing will change the binary again: afterPack does on
 * Windows and Linux, and mac-sign.cjs does after signing it, before the app's seal covers the
 * manifest. Returns that hash.
 */
function recordShippedNodeRuntime(resourcesDir) {
  const { path, manifest, actual, recorded } = shippedNodeRuntime(resourcesDir);
  if (recorded !== actual) {
    manifest.node = { ...manifest.node, binarySha256: actual };
    writeFileSync(path, `${JSON.stringify(manifest, null, 2)}\n`);
  }
  return actual;
}

/** Fails unless the packed host manifest records the runtime binary exactly as it is packed. */
function assertShippedNodeRuntimeRecorded(resourcesDir) {
  const { path, actual, recorded } = shippedNodeRuntime(resourcesDir);
  if (recorded !== actual) {
    throw new Error(`${path} records Node runtime ${recorded}, but the packed binary is ${actual}`);
  }
}

module.exports = {
  CACHE_ENV,
  RESOURCE_DIR,
  TARGETS,
  archiveMembers,
  assertShippedNodeRuntimeRecorded,
  binaryMachine,
  cacheRoot,
  extractRuntime,
  loadArchive,
  loadPins,
  officialUrl,
  packTarget,
  parsePins,
  prepareNodeRuntime,
  readTarMembers,
  readZipMembers,
  recordShippedNodeRuntime,
  requirePin,
  resourcesDirOf,
  verifyPackedNodeRuntime,
};
