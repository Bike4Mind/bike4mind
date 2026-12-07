const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Buffer } = require('node:buffer');
const { createHash } = require('node:crypto');
const { createServer } = require('node:http');
const { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { crc32, deflateRawSync, gzipSync } = require('node:zlib');
const { Arch } = require('electron-builder');
const runtime = require('./node-runtime.cjs');
const afterPack = require('./after-pack.cjs');
const { NODE_ENTITLEMENTS, signMacApp, withNodeRuntimeSigning } = require('./mac-sign.cjs');

const VERSION = '24.1.2';
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

/** Executable headers as the afterPack check reads them. */
function machO(cpu) {
  const bytes = Buffer.alloc(64);
  bytes.writeUInt32LE(0xfeedfacf, 0);
  bytes.writeUInt32LE(cpu, 4);
  return bytes;
}
function elf(machine) {
  const bytes = Buffer.alloc(64);
  bytes.writeUInt32BE(0x7f454c46, 0);
  bytes.writeUInt16LE(machine, 18);
  return bytes;
}
function pe(machine) {
  const bytes = Buffer.alloc(128);
  bytes.write('MZ', 0, 'ascii');
  bytes.writeUInt32LE(0x40, 0x3c);
  bytes.writeUInt32LE(0x00004550, 0x40);
  bytes.writeUInt16LE(machine, 0x44);
  return bytes;
}
const BINARIES = {
  'darwin-arm64': machO(0x0100000c),
  'darwin-x64': machO(0x01000007),
  'linux-x64': elf(62),
  'win32-x64': pe(0x8664),
  'win32-arm64': pe(0xaa64),
};

function tarHeader(name, size, type, prefix = '') {
  const header = Buffer.alloc(512, 0);
  header.write(name, 0, 100, 'utf8');
  header.write('0000755\0', 100, 8, 'ascii');
  header.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii');
  header.write(type, 156, 1, 'ascii');
  header.write('ustar\0', 257, 6, 'ascii');
  header.write('00', 263, 2, 'ascii');
  header.write(prefix, 345, 155, 'utf8');
  header.fill(0x20, 148, 156);
  let sum = 0;
  for (const byte of header) sum += byte;
  header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
  return header;
}
function tarEntry(name, data, { type = '0', prefix = '' } = {}) {
  const padding = Buffer.alloc((512 - (data.length % 512)) % 512, 0);
  return [tarHeader(name, data.length, type, prefix), data, padding];
}
/** A gzipped tar shaped like nodejs.org's: decoy LICENSE files, a ustar prefix and a pax path. */
function nodeTarball(key, { binary = BINARIES[key], omitBinary = false, extra = [] } = {}) {
  const root = `node-v${VERSION}-${runtime.TARGETS[key].dist}`;
  const pax = Buffer.from(`${`xx path=${root}/bin/node\n`.length} path=${root}/bin/node\n`);
  const parts = [
    ...tarEntry(`${root}/`, Buffer.alloc(0), { type: '5' }),
    ...tarEntry('LICENSE', Buffer.from('npm license'), { prefix: `${root}/lib/node_modules/npm` }),
    ...tarEntry(`${root}/LICENSE`, Buffer.from('Node.js license')),
    ...tarEntry(`${root}/include/node/node.h`, Buffer.from('header')),
    ...(omitBinary ? [] : [...tarEntry('PaxHeader', pax, { type: 'x' }), ...tarEntry('ignored-by-pax', binary)]),
    ...extra,
    Buffer.alloc(1024, 0),
  ];
  return gzipSync(Buffer.concat(parts));
}
/** A zip shaped like nodejs.org's Windows builds, deflated except where `stored` says. */
function nodeZip(key, { binary = BINARIES[key], duplicate = false } = {}) {
  const root = `node-v${VERSION}-${runtime.TARGETS[key].dist}`;
  const files = [
    [`${root}/LICENSE`, Buffer.from('Node.js license'), 0],
    [`${root}/node_modules/npm/LICENSE`, Buffer.from('npm license'), 8],
    [`${root}/node.exe`, binary, 8],
    ...(duplicate ? [[`${root}/node.exe`, Buffer.from('second'), 0]] : []),
  ];
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, data, method] of files) {
    const body = method === 8 ? deflateRawSync(data) : data;
    const nameBytes = Buffer.from(name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc32(data), 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc32(data), 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, nameBytes, body);
    centrals.push(central, nameBytes);
    offset += local.length + nameBytes.length + body.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}
function archiveFor(key, options) {
  return runtime.TARGETS[key].archive === 'zip' ? nodeZip(key, options) : nodeTarball(key, options);
}
function pinsFor(archives) {
  const targets = {};
  for (const [key, archive] of Object.entries(archives)) {
    targets[key] = { url: runtime.officialUrl(VERSION, key), sha256: sha256(archive) };
  }
  return runtime.parsePins({ version: VERSION, targets });
}
function scratch() {
  return mkdtempSync(join(tmpdir(), 'b4m-node-runtime-'));
}
/** A cache already holding `archive` under its pin. */
function seedCache(cacheDir, pin, archive) {
  const directory = join(cacheDir, pin.sha256);
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, pin.url.split('/').pop()), archive);
}
const noDownload = () => assert.fail('the cache should have been used');

test('the pinned runtimes cover the release matrix, each at its official nodejs.org URL', () => {
  const pins = runtime.loadPins();
  assert.match(pins.version, /^24\.[0-9]+\.[0-9]+$/);
  assert.deepEqual(Object.keys(pins.targets).sort(), ['darwin-arm64', 'linux-x64', 'win32-arm64', 'win32-x64']);
});

test('remote-only pins sit beside the packaged ones without ever being packaged', async () => {
  const pins = runtime.loadPins();
  assert.deepEqual(Object.keys(pins.remoteOnlyTargets).sort(), ['darwin-x64', 'linux-arm64']);
  for (const key of Object.keys(pins.remoteOnlyTargets)) {
    assert.equal(Object.hasOwn(pins.targets, key), false);
    // Packaging only ever asks `targets`: these two still fail before anything is fetched, so no
    // installer gains a runtime from them.
    const [electronPlatformName] = key.split('-');
    const arch = key.endsWith('arm64') ? Arch.arm64 : Arch.x64;
    await assert.rejects(
      runtime.prepareNodeRuntime({ electronPlatformName, arch }, { pins, cacheDir: scratch(), download: noDownload }),
      new RegExp(`No Node runtime is pinned for ${key} `)
    );
  }
});

test('a remote-only pin must be a distinct tar.gz build at its official URL', () => {
  const good = key => ({ url: runtime.officialUrl(VERSION, key), sha256: 'a'.repeat(64) });
  const base = { 'linux-x64': good('linux-x64') };
  const withRemote = remoteOnlyTargets => ({ version: VERSION, targets: base, remoteOnlyTargets });
  const cases = [
    [withRemote({ 'linux-x64': good('linux-x64') }), /in both targets and remoteOnlyTargets/],
    [withRemote({ 'win32-x64': good('win32-x64') }), /must be a tar.gz build/],
    [withRemote({ 'linux-arm64': { ...good('linux-arm64'), sha256: 'b'.repeat(63) } }), /not a hex SHA-256/],
    [withRemote({ 'linux-arm64': { ...good('linux-arm64'), url: 'https://example.com/node.tar.gz' } }), /url must be/],
    [withRemote({ 'linux-ia32': good('linux-x64') }), /unknown target/],
  ];
  for (const [raw, message] of cases) assert.throws(() => runtime.parsePins(raw), message);
  assert.deepEqual(runtime.parsePins({ version: VERSION, targets: base }).remoteOnlyTargets, {});
});

test('pins that point elsewhere, carry no hash or predate Node 24 are refused', () => {
  const url = runtime.officialUrl(VERSION, 'linux-x64');
  const good = { url, sha256: 'a'.repeat(64) };
  const cases = [
    [{ version: VERSION, targets: { 'linux-x64': { ...good, url: url.replace('nodejs.org', 'example.com') } } }, /url must be/],
    [{ version: VERSION, targets: { 'linux-x64': { ...good, sha256: 'A'.repeat(64) } } }, /not a hex SHA-256/],
    [{ version: '22.1.0', targets: { 'linux-x64': { ...good, url: runtime.officialUrl('22.1.0', 'linux-x64') } } }, /older than Node 24/],
    [{ version: VERSION, targets: { 'linux-ia32': good } }, /unknown target/],
    [{ version: VERSION, targets: {} }, /no targets/],
  ];
  for (const [raw, message] of cases) assert.throws(() => runtime.parsePins(raw), message);
});

test('packaging a platform/arch with no pin fails before anything is fetched', async () => {
  const pins = pinsFor({ 'darwin-arm64': nodeTarball('darwin-arm64') });
  const context = { electronPlatformName: 'darwin', arch: Arch.x64 };
  await assert.rejects(
    runtime.prepareNodeRuntime(context, { pins, cacheDir: scratch(), download: noDownload }),
    /No Node runtime is pinned for darwin-x64 .*\(pinned: darwin-arm64\)/
  );
  const windowsArm = { electronPlatformName: 'win32', arch: Arch.arm64 };
  await assert.rejects(
    runtime.prepareNodeRuntime(windowsArm, { pins: pinsFor({ 'win32-x64': nodeZip('win32-x64') }), download: noDownload }),
    /No Node runtime is pinned for win32-arm64/
  );
});

test('a download that does not match its pin fails and leaves nothing in the cache', async () => {
  const archive = nodeTarball('linux-x64');
  const server = createServer((_request, response) => response.end(archive));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const cacheDir = scratch();
  const served = `http://127.0.0.1:${server.address().port}/node.tar.gz`;
  try {
    const wrong = { url: served, sha256: sha256(Buffer.from('something else')) };
    await assert.rejects(runtime.loadArchive(wrong, { cacheDir }), /has SHA-256 .* but node-runtime\.json pins/);
    assert.deepEqual(readdirSync(join(cacheDir, wrong.sha256)), []);

    const right = { url: served, sha256: sha256(archive) };
    const first = await runtime.loadArchive(right, { cacheDir });
    assert.equal(first.downloaded, true);
    assert.deepEqual(first.archive, archive);
    const second = await runtime.loadArchive(right, { cacheDir, download: noDownload });
    assert.equal(second.downloaded, false);
  } finally {
    server.close();
    rmSync(cacheDir, { recursive: true, force: true });
  }
});

test('a cached archive is checked on every use, so a corrupted cache fails packaging', async () => {
  const archive = nodeTarball('linux-x64');
  const pins = pinsFor({ 'linux-x64': archive });
  const pin = pins.targets['linux-x64'];
  const cacheDir = scratch();
  try {
    seedCache(cacheDir, pin, archive.subarray(0, archive.length - 10));
    await assert.rejects(
      runtime.loadArchive(pin, { cacheDir, download: noDownload }),
      /has SHA-256 .* but node-runtime\.json pins .*delete it to download again/
    );
  } finally {
    rmSync(cacheDir, { recursive: true, force: true });
  }
});

test('beforePack names the runtime by its pinned archive hash and its binary as extracted', async () => {
  const archive = nodeZip('win32-arm64');
  const pins = pinsFor({ 'win32-arm64': archive });
  const root = scratch();
  try {
    const cacheDir = join(root, 'cache');
    seedCache(cacheDir, pins.targets['win32-arm64'], archive);
    const context = { electronPlatformName: 'win32', arch: Arch.arm64 };
    const node = await runtime.prepareNodeRuntime(context, { pins, cacheDir, download: noDownload, outputRoot: join(root, 'out') });
    assert.deepEqual(node, {
      version: VERSION,
      platform: 'win32-arm64',
      archiveSha256: sha256(archive),
      binarySha256: sha256(BINARIES['win32-arm64']),
    });
    assert.deepEqual(readFileSync(join(root, 'out', 'win-arm64', 'node.exe')), BINARIES['win32-arm64']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('extraction writes only the binary and LICENSE, from tarballs and zips alike', () => {
  for (const key of ['darwin-arm64', 'linux-x64', 'win32-x64', 'win32-arm64']) {
    const root = scratch();
    try {
      const outDir = join(root, 'out');
      mkdirSync(outDir);
      writeFileSync(join(outDir, 'stale'), 'from a previous build');
      runtime.extractRuntime(archiveFor(key), { version: VERSION, key, outDir });
      const binary = key.startsWith('win32-') ? 'node.exe' : 'node';
      assert.deepEqual(readdirSync(outDir).sort(), ['LICENSE', binary], key);
      assert.deepEqual(readFileSync(join(outDir, binary)), BINARIES[key], key);
      assert.equal(readFileSync(join(outDir, 'LICENSE'), 'utf8'), 'Node.js license', key);
      if (process.platform !== 'win32' && binary === 'node') {
        assert.equal(statSync(join(outDir, binary)).mode & 0o777, 0o755, key);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test('an archive without the binary, or with an ambiguous one, is refused', () => {
  const root = scratch();
  const outDir = join(root, 'out');
  const prefix = `node-v${VERSION}-linux-x64`;
  try {
    const cases = [
      [nodeTarball('linux-x64', { omitBinary: true }), 'linux-x64', /bin\/node is missing/],
      [
        nodeTarball('linux-x64', { omitBinary: true, extra: tarEntry(`${prefix}/bin/node`, Buffer.alloc(0), { type: '2' }) }),
        'linux-x64',
        /is not a regular file/,
      ],
      [nodeTarball('linux-x64', { extra: tarEntry(`${prefix}/bin/node`, Buffer.from('second')) }), 'linux-x64', /appears twice/],
      [nodeZip('win32-x64', { duplicate: true }), 'win32-x64', /appears twice/],
    ];
    for (const [archive, key, message] of cases) {
      assert.throws(() => runtime.extractRuntime(archive, { version: VERSION, key, outDir }), message);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/** A packed app's layout around `runtimeFiles`, with a host manifest naming `manifestNode`. */
function packedApp(key, runtimeFiles, manifestNode) {
  const root = scratch();
  const electronPlatformName = key.split('-')[0];
  const appOutDir = join(root, 'app');
  const app = join(appOutDir, 'Bike4Mind.app');
  const resources = electronPlatformName === 'darwin' ? join(app, 'Contents', 'Resources') : join(appOutDir, 'resources');
  mkdirSync(join(resources, 'node-runtime'), { recursive: true });
  mkdirSync(join(resources, 'host'), { recursive: true });
  for (const [name, data] of Object.entries(runtimeFiles)) writeFileSync(join(resources, 'node-runtime', name), data);
  const manifestPath = join(resources, 'host', 'manifest.json');
  writeFileSync(manifestPath, JSON.stringify({ schema: 1, node: manifestNode }));
  const context = { electronPlatformName, appOutDir, packager: { appInfo: { productFilename: 'Bike4Mind' } } };
  const readNode = () => JSON.parse(readFileSync(manifestPath, 'utf8')).node;
  return { root, app, resources, context, readNode };
}

/** What signing does to a binary, as far as these checks can tell: its bytes change, its header does not. */
const signed = bytes => Buffer.concat([bytes, Buffer.from(`signature ${bytes.length}`)]);

const LICENSE = Buffer.from('Node.js license');

/** The manifest entry before-pack.cjs writes for `key`: both hashes as of extraction. */
function extractedEntry(pins, key) {
  return {
    version: VERSION,
    platform: key,
    archiveSha256: pins.targets[key].sha256,
    binarySha256: sha256(BINARIES[key]),
  };
}

test('afterPack checks the runtime by what signing cannot change and records the binary as shipped', async () => {
  const archives = { 'win32-x64': nodeZip('win32-x64'), 'win32-arm64': nodeZip('win32-arm64'), 'darwin-arm64': nodeTarball('darwin-arm64') };
  const pins = pinsFor(archives);
  const pack = async (key, runtimeFiles, { node = extractedEntry(pins, key), reports = null } = {}) => {
    const archName = key.split('-')[1];
    const { root, context, readNode } = packedApp(key, runtimeFiles, node);
    try {
      const verify = packed => runtime.verifyPackedNodeRuntime(packed, { pins, archName, readVersion: () => reports });
      await afterPack(context, { verify });
      return readNode();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };

  for (const key of ['win32-x64', 'win32-arm64', 'darwin-arm64']) {
    const binary = key.startsWith('win32') ? 'node.exe' : 'node';
    assert.deepEqual(await pack(key, { [binary]: BINARIES[key], LICENSE }), extractedEntry(pins, key));
  }

  // electron-builder signs each extraResources .exe as it copies it: the bytes changed after
  // extraction, the archive hash still proves provenance and the manifest names what ships.
  const shipped = signed(BINARIES['win32-arm64']);
  assert.deepEqual(await pack('win32-arm64', { 'node.exe': shipped, LICENSE }, { reports: `v${VERSION}` }), {
    ...extractedEntry(pins, 'win32-arm64'),
    binarySha256: sha256(shipped),
  });

  await assert.rejects(pack('win32-arm64', { 'node.exe': BINARIES['win32-x64'], LICENSE }), /is not a win32-arm64 executable/);
  await assert.rejects(pack('win32-arm64', {}), /must hold exactly LICENSE and node\.exe, found \[\]/);
  await assert.rejects(
    pack('darwin-arm64', { node: BINARIES['darwin-arm64'], LICENSE, npm: LICENSE }),
    /must hold exactly LICENSE and node/
  );
  await assert.rejects(
    pack('win32-arm64', { 'node.exe': BINARIES['win32-arm64'], LICENSE }, { node: extractedEntry(pins, 'win32-x64') }),
    /does not name the win32-arm64 runtime/
  );
  await assert.rejects(
    pack('win32-arm64', { 'node.exe': BINARIES['win32-arm64'], LICENSE }, { node: { ...extractedEntry(pins, 'win32-arm64'), archiveSha256: 'f'.repeat(64) } }),
    /does not name the win32-arm64 runtime/
  );
  await assert.rejects(pack('win32-x64', { 'node.exe': BINARIES['win32-x64'], LICENSE }, { reports: 'v22.0.0' }), /reports v22\.0\.0, not v24\.1\.2/);
});

/**
 * Stands in for electron-builder's macCodeSign.sign: like @electron/osx-sign, it asks optionsForFile
 * about each file just before signing it, nested files first and the app last.
 */
function fakeOsxSign(calls, { eager = false } = {}) {
  return async options => {
    const node = join(options.app, 'Contents', 'Resources', 'node-runtime', 'node');
    const files = [node, join(options.app, 'Contents', 'Frameworks', 'Bike4Mind Helper.app'), options.app];
    const perFile = eager ? new Map(files.map(file => [file, options.optionsForFile(file)])) : null;
    for (const file of files) {
      calls.push([file, perFile ? perFile.get(file) : options.optionsForFile(file)]);
      if (file === node) writeFileSync(node, signed(readFileSync(node)));
    }
  };
}

test('macOS signing gives the Node runtime its own entitlements and records its signed hash before the app is sealed', async () => {
  const pins = pinsFor({ 'darwin-arm64': nodeTarball('darwin-arm64') });
  const { root, app, readNode } = packedApp('darwin-arm64', { node: BINARIES['darwin-arm64'], LICENSE }, extractedEntry(pins, 'darwin-arm64'));
  const inherited = { entitlements: '/build/entitlements.mac.plist', hardenedRuntime: true, timestamp: 'http://ts' };
  try {
    const calls = [];
    await signMacApp({ app, identity: '-', optionsForFile: () => inherited }, fakeOsxSign(calls));
    assert.deepEqual(calls.map(([, fileOptions]) => fileOptions), [{ ...inherited, entitlements: NODE_ENTITLEMENTS }, inherited, inherited]);
    assert.deepEqual(readNode(), { ...extractedEntry(pins, 'darwin-arm64'), binarySha256: sha256(signed(BINARIES['darwin-arm64'])) });
    assert.equal(withNodeRuntimeSigning({ app, identity: '-' }).identity, '-');

    // A signer that settled every file's options up front would record the unsigned binary.
    await assert.rejects(signMacApp({ app, identity: '-' }, fakeOsxSign([], { eager: true })), /records Node runtime [0-9a-f]{64}, but the packed binary is/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  assert.ok(existsSync(NODE_ENTITLEMENTS));
  assert.match(readFileSync(NODE_ENTITLEMENTS, 'utf8'), /<key>com\.apple\.security\.cs\.allow-jit<\/key>\s*<true\/>\s*<\/dict>/);
  assert.equal(readFileSync(NODE_ENTITLEMENTS, 'utf8').match(/<key>/g).length, 1);
});
