import base64
import hashlib
import json
from pathlib import Path
import tempfile
import unittest
import zlib

import yaml

from distribution import assemble, bake_install, embedded_blockmap_size, feed_url, mac_requirement, prune, verify_linux

P256_KEY = 'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE' + 'A' * 86 + '=='


def appimage(payload=b'AppImage fixture'):
    blockmap = {'version': '2', 'files': [{'name': 'file', 'offset': 0,
                'sizes': [len(payload)], 'checksums': ['fixture-checksum']}]}
    compressor = zlib.compressobj(wbits=-15)
    compressed = compressor.compress(json.dumps(blockmap).encode()) + compressor.flush()
    return payload + compressed + len(compressed).to_bytes(4, 'big')


class DistributionTest(unittest.TestCase):
    def test_builder_metadata_comparison_allows_exact_match_and_denies_mismatch(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            payload = appimage()
            (root / 'test.AppImage').write_bytes(payload)
            entry = {'url': 'test.AppImage', 'size': len(payload),
                     'sha512': base64.b64encode(hashlib.sha512(payload).digest()).decode(),
                     'blockMapSize': int.from_bytes(payload[-4:], 'big')}
            manifest = root / 'latest-linux.yml'
            manifest.write_text(yaml.safe_dump({'files': [entry]}))
            verify_linux(root)
            preview = root / 'pr-linux.yml'
            manifest.rename(preview)
            verify_linux(root)
            preview.unlink()
            with self.assertRaisesRegex(ValueError, 'Missing builder Linux'):
                verify_linux(root)
            preview.write_text(yaml.safe_dump({'files': [entry]}))
            for key in ('size', 'sha512', 'blockMapSize'):
                with self.subTest(key=key):
                    wrong = {**entry, key: 'incorrect'}
                    manifest.write_text(yaml.safe_dump({'files': [wrong]}))
                    with self.assertRaises(ValueError):
                        verify_linux(root)
                    missing = {name: value for name, value in entry.items() if name != key}
                    manifest.write_text(yaml.safe_dump({'files': [missing]}))
                    with self.assertRaises(ValueError):
                        verify_linux(root)

    def test_invalid_embedded_blockmaps_are_rejected(self):
        for payload in (b'', b'bad', b'data' + bytes(4), b'data' + (999).to_bytes(4, 'big'),
                        b'not deflated' + (4).to_bytes(4, 'big'), appimage()[:-5] + appimage()[-4:],
                        b'extra' + appimage()):
            with self.subTest(payload=payload), self.assertRaises(ValueError):
                embedded_blockmap_size(payload)

    def test_destination_gate(self):
        for value in ('', 'source/repo', 'SOURCE/REPO', 'owner/', '../repo', 'other/distribution', 'https://github.com/o/r'):
            with self.assertRaises(ValueError):
                feed_url(value, 'source/repo')
        self.assertEqual(feed_url('owner/dist', 'owner/source'),
                         'https://github.com/owner/dist/releases/latest/download/')

    def test_manifests_pin_payloads_and_hash_actual_bytes(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            for suffix in ('arm64.dmg', 'arm64.dmg.blockmap', 'arm64.zip', 'arm64.zip.blockmap', 'x64.AppImage',
                           'setup.exe', 'setup.exe.blockmap'):
                (root / f'Bike4Mind-0.2.2-{suffix}').write_bytes(appimage() if suffix == 'x64.AppImage' else suffix.encode())
            (root / 'install.sh').write_text('#!/bin/sh\n')
            assemble(root, '0.2.2', 'owner/dist', 'owner/source')
            self.assertIn('  install.sh\n', (root / 'SHA256SUMS.txt').read_text())
            self.assertFalse((root / 'Bike4Mind-0.2.2-arm64.dmg.blockmap').exists())
            original = (root / 'SHA256SUMS.txt').read_text()
            for manifest_name in ('latest-mac.yml', 'latest-linux.yml', 'latest.yml'):
                manifest = yaml.safe_load((root / manifest_name).read_text())
                self.assertEqual(manifest['version'], '0.2.2')
                for file in manifest['files']:
                    self.assertTrue(file['url'].startswith('https://github.com/owner/dist/releases/download/desktop-v0.2.2/'))
                    payload = (root / file['url'].split('/')[-1]).read_bytes()
                    self.assertEqual(file['size'], len(payload))
                    self.assertEqual(file['sha512'], base64.b64encode(hashlib.sha512(payload).digest()).decode())
                    if manifest_name == 'latest-linux.yml':
                        self.assertEqual(file['blockMapSize'], int.from_bytes(payload[-4:], 'big'))
                    else:
                        self.assertNotIn('blockMapSize', file)
            assemble(root, '0.2.2', 'owner/dist', 'owner/source')
            self.assertEqual((root / 'SHA256SUMS.txt').read_text(), original)
            assemble(root, '0.2.2', 'owner/dist', 'owner/source', 'adhoc')
            self.assertFalse((root / 'latest-mac.yml').exists())
            self.assertTrue((root / 'latest-linux.yml').exists())
            self.assertNotIn('latest-mac.yml', (root / 'SHA256SUMS.txt').read_text())
            self.assertIn('  latest.yml\n', (root / 'SHA256SUMS.txt').read_text())
            self.assertTrue((root / 'Bike4Mind-0.2.2-arm64.dmg').exists())
            self.assertEqual(sorted(p.name for p in root.iterdir()),
                             ['Bike4Mind-0.2.2-arm64.dmg', 'Bike4Mind-0.2.2-setup.exe', 'Bike4Mind-0.2.2-setup.exe.blockmap',
                              'Bike4Mind-0.2.2-x64.AppImage', 'SHA256SUMS.txt',
                              'install.sh', 'latest-linux.yml', 'latest.yml'])
            with self.assertRaises(ValueError):
                assemble(root, '0.2.2', 'owner/dist', 'owner/source', '')
            (root / 'install.sh').unlink()
            with self.assertRaises(ValueError):
                assemble(root, '0.2.2', 'owner/dist', 'owner/source', 'adhoc')
            (root / 'install.sh').write_text('#!/bin/sh\n')
            (root / 'Bike4Mind-0.2.2-arm64.zip').write_bytes(b'')
            (root / 'Bike4Mind-0.2.2-arm64.zip.blockmap').write_bytes(b'blockmap')
            with self.assertRaises(ValueError):
                assemble(root, '0.2.2', 'owner/dist', 'owner/source')

    def test_self_signed_mode_publishes_the_mac_update_feed(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            for suffix in ('arm64.dmg', 'arm64.dmg.blockmap', 'arm64.zip', 'arm64.zip.blockmap', 'x64.AppImage',
                           'setup.exe', 'setup.exe.blockmap'):
                (root / f'Bike4Mind-0.2.2-{suffix}').write_bytes(appimage() if suffix == 'x64.AppImage' else suffix.encode())
            (root / 'install.sh').write_text('#!/bin/sh\n')
            assemble(root, '0.2.2', 'owner/dist', 'owner/source', 'selfsigned')
            manifest = yaml.safe_load((root / 'latest-mac.yml').read_text())
            zip_payload = (root / 'Bike4Mind-0.2.2-arm64.zip').read_bytes()
            self.assertEqual(manifest['path'],
                             'https://github.com/owner/dist/releases/download/desktop-v0.2.2/Bike4Mind-0.2.2-arm64.zip')
            self.assertEqual(manifest['sha512'], base64.b64encode(hashlib.sha512(zip_payload).digest()).decode())
            checksums = (root / 'SHA256SUMS.txt').read_text()
            for name in ('latest-mac.yml', 'Bike4Mind-0.2.2-arm64.zip', 'Bike4Mind-0.2.2-arm64.zip.blockmap'):
                self.assertIn(f'  {name}\n', checksums)
            self.assertFalse((root / 'Bike4Mind-0.2.2-arm64.dmg.blockmap').exists())
            (root / 'Bike4Mind-0.2.2-arm64.zip').unlink()
            with self.assertRaises(ValueError):
                assemble(root, '0.2.2', 'owner/dist', 'owner/source', 'selfsigned')

    def test_missing_windows_installer_or_blockmap_fails(self):
        for missing in ('Bike4Mind-0.2.2-setup.exe', 'Bike4Mind-0.2.2-setup.exe.blockmap'):
            for mode in ('signed', 'selfsigned', 'adhoc'):
                with self.subTest(missing=missing, mode=mode), tempfile.TemporaryDirectory() as directory:
                    root = Path(directory)
                    for suffix in ('arm64.dmg', 'arm64.zip', 'arm64.zip.blockmap', 'x64.AppImage',
                                   'setup.exe', 'setup.exe.blockmap'):
                        (root / f'Bike4Mind-0.2.2-{suffix}').write_bytes(
                            appimage() if suffix == 'x64.AppImage' else suffix.encode())
                    (root / 'install.sh').write_text('#!/bin/sh\n')
                    (root / missing).unlink()
                    with self.assertRaises(ValueError):
                        assemble(root, '0.2.2', 'owner/dist', 'owner/source', mode)

    def test_prune_keeps_only_checksummed_assets(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            for suffix in ('arm64.dmg', 'arm64.dmg.blockmap', 'arm64.zip', 'arm64.zip.blockmap', 'x64.AppImage',
                           'setup.exe', 'setup.exe.blockmap'):
                (root / f'Bike4Mind-0.2.2-{suffix}').write_bytes(appimage() if suffix == 'x64.AppImage' else suffix.encode())
            (root / 'SHA256SUMS.txt').write_text('abc  Bike4Mind-0.2.2-arm64.dmg\nabc  Bike4Mind-0.2.2-x64.AppImage\n')
            prune(root)
            self.assertEqual(sorted(p.name for p in root.iterdir()),
                             ['Bike4Mind-0.2.2-arm64.dmg', 'Bike4Mind-0.2.2-x64.AppImage', 'SHA256SUMS.txt'])

    def test_mac_requirement_pins_the_signer(self):
        self.assertEqual(mac_requirement('signed', team_id='ABCDE12345'),
                         'anchor apple generic and identifier "com.bike4mind.desktop"'
                         ' and certificate leaf[subject.OU] = "ABCDE12345"')
        self.assertEqual(mac_requirement('selfsigned', cert_sha1='AB' * 20),
                         f'identifier "com.bike4mind.desktop" and certificate leaf = H"{"ab" * 20}"')
        self.assertEqual(mac_requirement('adhoc'), '')
        for args in (('signed', ''), ('signed', 'abcde12345'), ('signed', 'ABCDE1234"'), ('selfsigned', '', 'ab' * 19),
                     ('unknown',)):
            with self.subTest(args=args), self.assertRaises(ValueError):
                mac_requirement(*args)

    def test_bake_install_fills_each_placeholder_once(self):
        with tempfile.TemporaryDirectory() as directory:
            script = Path(directory) / 'install.sh'
            script.write_text("#!/bin/sh\nRELEASE_KEY=''\nMAC_REQUIREMENT=''\nmain\n")
            requirement = mac_requirement('signed', team_id='ABCDE12345')
            bake_install(script, P256_KEY, requirement)
            self.assertEqual(script.read_text(),
                             f"#!/bin/sh\nRELEASE_KEY='{P256_KEY}'\nMAC_REQUIREMENT='{requirement}'\nmain\n")
            with self.assertRaisesRegex(ValueError, 'exactly one empty RELEASE_KEY'):
                bake_install(script, P256_KEY, requirement)
            for key in ('MCowBQYDK2VwAyEA' + 'A' * 40 + '=', P256_KEY + 'x', "x'"):
                script.write_text("RELEASE_KEY=''\nMAC_REQUIREMENT=''\n")
                with self.subTest(key=key), self.assertRaises(ValueError):
                    bake_install(script, key, '')
            with self.assertRaises(ValueError):
                bake_install(script, '', "x' ; rm -rf ~ ; '")

    def test_repository_install_script_has_both_placeholders(self):
        text = (Path(__file__).resolve().parents[1] / 'install.sh').read_text()
        self.assertEqual(text.count("\nRELEASE_KEY=''\n"), 1)
        self.assertEqual(text.count("\nMAC_REQUIREMENT=''\n"), 1)

    def test_prune_keeps_the_checksum_signature(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            for name in ('SHA256SUMS.txt.sig', 'install.sh', 'stray.sig'):
                (root / name).write_text(name)
            (root / 'SHA256SUMS.txt').write_text('abc  install.sh\n')
            prune(root)
            self.assertEqual(sorted(p.name for p in root.iterdir()), ['SHA256SUMS.txt', 'SHA256SUMS.txt.sig', 'install.sh'])

    def test_prune_keeps_signatures_of_published_manifests_only(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            for name in ('latest.yml', 'latest.yml.sig', 'latest-linux.yml', 'latest-linux.yml.sig',
                         'latest-mac.yml.sig', 'Bike4Mind-0.2.2-setup.exe', 'Bike4Mind-0.2.2-setup.exe.sig'):
                (root / name).write_text(name)
            (root / 'SHA256SUMS.txt').write_text(
                'abc  Bike4Mind-0.2.2-setup.exe\nabc  latest-linux.yml\nabc  latest.yml\n')
            prune(root)
            self.assertEqual(sorted(p.name for p in root.iterdir()),
                             ['Bike4Mind-0.2.2-setup.exe', 'SHA256SUMS.txt', 'latest-linux.yml',
                              'latest-linux.yml.sig', 'latest.yml', 'latest.yml.sig'])
