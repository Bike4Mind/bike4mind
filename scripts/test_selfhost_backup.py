import datetime
import json
import os
from pathlib import Path
import re
import shlex
import stat
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

import selfhost_backup as sb

URI = 'mongodb://root:s3cret@mongo:27017/bike4mind?replicaSet=rs0&authSource=admin'
MINIO_PASSWORD = 'minio-pass-xyz'
COMPOSE_FILE = Path(__file__).resolve().parent.parent / 'compose.selfhost.yaml'
SERVER_7 = {'version': '7.0.48', 'fcv': '7.0', 'fcvTarget': None, 'uptimeSeconds': 3600}


def config(**overrides):
    env = {key: 'b-' + key.lower() for key in sb.BUCKET_KEYS}
    env.update(MINIO_ROOT_PASSWORD=MINIO_PASSWORD)
    env.update(overrides)
    return {'services': {'createbuckets': {'environment': env},
                         'app': {'environment': {'MONGODB_URI': URI,
                                                 'AWS_ENDPOINT_URL_S3': 'http://minio:9000'}}}}


class ResolveTargets(unittest.TestCase):
    def test_reads_all_seven_buckets_and_uri(self):
        uri, buckets = sb.resolve_targets(config())
        self.assertEqual(uri, URI)
        self.assertEqual(len(buckets), 7)
        self.assertEqual(buckets['FAB_FILE_BUCKET'], 'b-fab_file_bucket')

    def test_empty_bucket_fails(self):
        with self.assertRaisesRegex(ValueError, 'SLACK_EXPORT_BUCKET'):
            sb.resolve_targets(config(SLACK_EXPORT_BUCKET=''))

    def test_missing_uri_fails(self):
        cfg = config()
        cfg['services']['app']['environment'] = {}
        with self.assertRaisesRegex(ValueError, 'MONGODB_URI'):
            sb.resolve_targets(cfg)


    def test_external_mongo_refused(self):
        cfg = config()
        cfg['services']['app']['environment']['MONGODB_URI'] = 'mongodb+srv://u:p@cluster0.example.net/db'
        with self.assertRaisesRegex(ValueError, 'MONGODB_URI'):
            sb.resolve_targets(cfg)

    def test_external_mongo_host_in_list_refused(self):
        cfg = config()
        cfg['services']['app']['environment']['MONGODB_URI'] = 'mongodb://mongo:27017,other:27017/db'
        with self.assertRaisesRegex(ValueError, 'MONGODB_URI'):
            sb.resolve_targets(cfg)

    def test_lookalike_hosts_refused(self):
        for uri in ('mongodb://mongo.example.net:27017/db', 'mongodb://mongo-replica:27017/db',
                    'mongodb://mongo:27017,mongo2:27017/db'):
            cfg = config()
            cfg['services']['app']['environment']['MONGODB_URI'] = uri
            with self.assertRaisesRegex(ValueError, 'MONGODB_URI', msg=uri):
                sb.resolve_targets(cfg)
        for endpoint in ('https://minio.example.com', 'http://minio-2:9000', 'http://example.com/minio'):
            cfg = config()
            cfg['services']['app']['environment']['AWS_ENDPOINT_URL_S3'] = endpoint
            with self.assertRaisesRegex(ValueError, 'AWS_ENDPOINT_URL_S3', msg=endpoint):
                sb.resolve_targets(cfg)

    def test_external_object_storage_refused(self):
        cfg = config()
        cfg['services']['app']['environment']['AWS_ENDPOINT_URL_S3'] = 'https://s3.example.net'
        with self.assertRaisesRegex(ValueError, 'AWS_ENDPOINT_URL_S3'):
            sb.resolve_targets(cfg)

    def test_unset_object_storage_endpoint_refused(self):
        cfg = config()
        del cfg['services']['app']['environment']['AWS_ENDPOINT_URL_S3']
        with self.assertRaisesRegex(ValueError, 'AWS_ENDPOINT_URL_S3'):
            sb.resolve_targets(cfg)

    def test_bucket_keys_match_compose_createbuckets(self):
        text = COMPOSE_FILE.read_text()
        loop = re.search(r'for b in ((?:"\$\$\w+_BUCKET" ?)+); do', text).group(1)
        self.assertEqual(re.findall(r'\$\$(\w+_BUCKET)', loop), sb.BUCKET_KEYS)


class Commands(unittest.TestCase):
    compose = ['docker', 'compose', '-p', 'x']

    def test_instance_uri_drops_database_but_keeps_query(self):
        self.assertEqual(sb.instance_uri(URI), 'mongodb://root:s3cret@mongo:27017/?replicaSet=rs0&authSource=admin')

    def test_instance_uri_keeps_path_database_as_auth_source(self):
        self.assertEqual(sb.instance_uri('mongodb://app:pw@mongo:27017/bike4mind?replicaSet=rs0'),
                         'mongodb://app:pw@mongo:27017/?replicaSet=rs0&authSource=bike4mind')
        self.assertEqual(sb.instance_uri('mongodb://mongo:27017/bike4mind?replicaSet=rs0'),
                         'mongodb://mongo:27017/?replicaSet=rs0')

    def test_dump_and_restore_flags(self):
        self.assertIn('--oplog', sb.mongodump_cmd(self.compose)[-1])
        self.assertNotIn('--quiet', sb.mongodump_cmd(self.compose)[-1])
        self.assertNotIn('--quiet', sb.mongorestore_cmd(self.compose)[-1])

    def test_mongorestore_never_drops(self):
        cmd = sb.mongorestore_cmd(self.compose)[-1]
        self.assertIn('--oplogReplay', cmd)
        self.assertNotIn('--drop', cmd)

    def test_user_db_commands_skip_exactly_the_system_databases(self):
        for cmd in (sb.mongo_user_dbs_cmd(self.compose), sb.mongo_drop_dbs_cmd(self.compose)):
            self.assertIn('!["admin", "config", "local"].includes(n)', cmd[-1])
        self.assertIn(DROP_ACTION, sb.mongo_drop_dbs_cmd(self.compose)[-1])
        self.assertIn('const names = m.getDBNames().filter(', sb.mongo_drop_dbs_cmd(self.compose)[-1])
        self.assertNotIn('dropDatabase', sb.mongo_user_dbs_cmd(self.compose)[-1])

    def test_uri_never_in_container_argv(self):
        for cmd in (sb.mongodump_cmd(self.compose), sb.mongorestore_cmd(self.compose),
                    sb.mongo_user_dbs_cmd(self.compose), sb.mongo_drop_dbs_cmd(self.compose)):
            self.assertIn(sb.URI_ENV, cmd[cmd.index('-e') + 1])
            self.assertNotIn('--uri', cmd[-1])
            self.assertNotRegex(cmd[-1], r'(mongodump|mongorestore|mongosh)[^;]*\$\{?' + sb.URI_ENV)

    def test_with_config_writes_escaped_private_config_and_cleans_up(self):
        password = 'a\'b$c\\d"e%f'
        uri = f'mongodb://root:{password}@mongo:27017/'
        probe = ('probe() { ls -ld "$2" | cut -d" " -f1; cat "$2"; echo "$2"; }; '
                 + sb.with_config('probe'))
        out = subprocess.run(['/bin/sh', '-c', probe], env={**os.environ, sb.URI_ENV: uri},
                             capture_output=True, text=True, check=True).stdout.split('\n')
        mode, line, path = out[0], out[1], out[2]
        self.assertTrue(mode.startswith('-rw-------'), mode)
        self.assertEqual(line, "uri: '" + uri.replace("'", "''") + "'")
        self.assertFalse(os.path.exists(path), 'config file left behind')

    def test_load_passes_uri_by_environment_only(self):
        args = sb.parser().parse_args(['-p', 'x', 'backup', '--dest', '/d'])
        out = subprocess.CompletedProcess([], 0, stdout=json.dumps(config()))
        with mock.patch.object(sb, 'run', return_value=out):
            compose, _, env = sb.load(args)
        self.assertEqual(env[sb.URI_ENV], sb.instance_uri(URI))
        argv = ' '.join(compose + sb.mongodump_cmd(compose) + sb.mongorestore_cmd(compose)
                        + sb.mc_cmd(compose, Path('/o'), sb.mirror_script(['b'], False), False))
        self.assertNotIn('s3cret', argv)

    def test_backup_mc_runs_as_invoking_user(self):
        cmd = sb.mc_cmd(self.compose, Path('/o'), 's', False)
        self.assertEqual(cmd[cmd.index('--user') + 1], f'{os.getuid()}:{os.getgid()}')
        self.assertIn('MC_CONFIG_DIR=/tmp/.mc', cmd)
        self.assertNotIn('--user', sb.mc_cmd(self.compose, Path('/o'), 's', True))

    def test_mirror_directions_and_quoting(self):
        self.assertIn('mc mirror --quiet local/b /backup/b', sb.mirror_script(['b'], False))
        self.assertIn('mc mirror --quiet --overwrite /backup/b local/b', sb.mirror_script(['b'], True))
        self.assertIn("'a b'", sb.mirror_script(['a b'], False))
        self.assertNotIn('--remove', sb.mirror_script(['b'], True))
        self.assertIn('--overwrite --remove /backup/b local/b', sb.mirror_script(['b'], True, remove=True))

    def test_restore_mount_is_read_only(self):
        self.assertIn('/o:/backup:ro', sb.mc_cmd(self.compose, Path('/o'), 's', True))
        self.assertIn('/o:/backup', sb.mc_cmd(self.compose, Path('/o'), 's', False))


class Manifest(unittest.TestCase):
    def make_backup(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        dest = Path(tmp.name)
        (dest / sb.MONGO_ARCHIVE).write_bytes(b'dump')
        _, buckets = sb.resolve_targets(config())
        for name in buckets.values():
            (dest / 'objects' / name).mkdir(parents=True)
        (dest / 'objects' / 'b-fab_file_bucket' / 'f.bin').write_bytes(b'x')
        manifest = sb.build_manifest(dest, buckets, 't0', 't1', 'rev', SERVER_7)
        (dest / 'manifest.json').write_text(json.dumps(manifest))
        return dest, buckets, manifest

    def test_round_trip(self):
        dest, buckets, manifest = self.make_backup()
        self.assertEqual(manifest['buckets']['b-fab_file_bucket']['objects'], 1)
        self.assertEqual(sb.check_manifest(dest, buckets), manifest)

    def test_tampered_archive_rejected(self):
        dest, buckets, _ = self.make_backup()
        (dest / sb.MONGO_ARCHIVE).write_bytes(b'tampered')
        with self.assertRaisesRegex(ValueError, 'checksum'):
            sb.check_manifest(dest, buckets)

    def test_missing_object_rejected(self):
        dest, buckets, _ = self.make_backup()
        (dest / 'objects' / 'b-fab_file_bucket' / 'f.bin').unlink()
        with self.assertRaisesRegex(ValueError, 'Object count'):
            sb.check_manifest(dest, buckets)

    def test_missing_empty_bucket_directory_rejected(self):
        dest, buckets, _ = self.make_backup()
        (dest / 'objects' / 'b-app_files_bucket').rmdir()
        with self.assertRaisesRegex(ValueError, 'Missing object directory'):
            sb.check_manifest(dest, buckets)

    def test_unexpected_archive_name_rejected(self):
        dest, buckets, manifest = self.make_backup()
        manifest['mongo']['file'] = 'other.gz'
        (dest / 'manifest.json').write_text(json.dumps(manifest))
        with self.assertRaisesRegex(ValueError, 'archive name'):
            sb.check_manifest(dest, buckets)

    def test_bucket_set_mismatch_rejected(self):
        dest, _, _ = self.make_backup()
        _, other = sb.resolve_targets(config(APP_FILES_BUCKET='renamed'))
        with self.assertRaisesRegex(ValueError, 'bucket set'):
            sb.check_manifest(dest, other)


def make_backup_dir(test, server=SERVER_7, finished='t1'):
    """server=None writes a manifest from before mongo_server was recorded."""
    tmp = tempfile.TemporaryDirectory()
    test.addCleanup(tmp.cleanup)
    dest = Path(tmp.name)
    (dest / sb.MONGO_ARCHIVE).write_bytes(b'dump')
    _, buckets = sb.resolve_targets(config())
    for name in buckets.values():
        (dest / 'objects' / name).mkdir(parents=True)
    manifest = sb.build_manifest(dest, buckets, 't0', finished, 'r', server or SERVER_7)
    if server is None:
        del manifest['mongo_server']
    (dest / 'manifest.json').write_text(json.dumps(manifest))
    return dest, buckets


ENV = {sb.URI_ENV: 'mongodb://root:pw@mongo:27017/'}
DROP_ACTION = 'names.forEach(n => m.getDB(n).dropDatabase())'


def assert_mongo_steps_wired(test, cmds, kwargs_list):
    """Every Mongo tool step streams redacted stderr and carries the URI in its environment."""
    seen = 0
    for cmd, kwargs in zip(cmds, kwargs_list):
        if kind(cmd) in ('mongodump', 'mongorestore', 'mongosh', 'server-info'):
            seen += 1
            test.assertIs(kwargs.get('redact_stderr'), True, cmd[-1])
            test.assertIn(sb.URI_ENV, kwargs.get('env') or {}, cmd[-1])
    test.assertGreater(seen, 0)


def recorder(user_dbs='', counts=None, server=SERVER_7):
    """counts: {bucket: n} per `mc ls` call, as a list (before, after); defaults to empty then the backup's."""
    calls = []
    calls_kwargs = []
    count_outputs = list(counts or [])

    def fake_run(cmd, **kwargs):
        calls.append(cmd)
        calls_kwargs.append(kwargs)
        text = ' '.join(cmd)
        out = ''
        if 'buildInfo' in text:
            out = json.dumps(server)
        elif 'mongosh' in text:
            out = user_dbs
        elif 'mc ls' in text:
            out = ''.join(f'{name} {n}\n' for name, n in count_outputs.pop(0).items())
        return subprocess.CompletedProcess(cmd, 0, stdout=out)

    fake_run.kwargs = calls_kwargs
    return calls, fake_run


def kind(cmd):
    text = ' '.join(cmd)
    if 'buildInfo' in text:
        return 'server-info'
    for name in ('mongorestore', 'mongodump', 'mongosh', 'mc mirror', 'mc ls', 'createbuckets', ' up '):
        if name in text and not (name == 'createbuckets' and ('mc mirror' in text)):
            return name.strip()
    return text


class Restore(unittest.TestCase):
    def restore(self, user_dbs='', *flags, dest=None, stored=None, after=None, target=SERVER_7, backup_server=SERVER_7):
        backup_dir, buckets = make_backup_dir(self, backup_server)
        counts = [{name: output.get(name, 0) for name in buckets.values()}
                  for output in (stored or {}, after or {})]
        calls, fake_run = recorder(user_dbs, counts, target)
        args = sb.parser().parse_args(['restore', '--from', str(dest or backup_dir), *flags])
        with mock.patch.object(sb, 'load', return_value=(['docker', 'compose'], buckets, ENV)), \
                mock.patch.object(sb, 'run', side_effect=fake_run):
            try:
                sb.restore(args)
            finally:
                self.calls = calls
                self.kwargs = fake_run.kwargs
        return calls

    def test_fresh_target_call_order_and_no_drop(self):
        calls = self.restore()
        self.assertEqual([kind(c) for c in calls],
                         ['up', 'server-info', 'mongosh', 'mc ls', 'mongorestore', 'createbuckets', 'mc mirror', 'mc ls'])
        self.assertNotIn('--drop', calls[4][-1])
        self.assertIn('--stopOnError', calls[4][-1])
        self.assertNotIn('--remove', calls[6][-1])
        self.assertIn('print(names.join', calls[2][-1])
        self.assertNotIn('dropDatabase', calls[2][-1])
        assert_mongo_steps_wired(self, calls, self.kwargs)

    def test_populated_target_aborts_before_any_write(self):
        with self.assertRaisesRegex(SystemExit, 'already has data'):
            self.restore('bike4mind\n')
        self.assertEqual([kind(c) for c in self.calls], ['up', 'server-info', 'mongosh', 'mc ls'])
        self.assertIn('print(names.join', self.calls[2][-1])
        self.assertNotIn('dropDatabase', self.calls[2][-1])
        assert_mongo_steps_wired(self, self.calls, self.kwargs)

    def test_yes_drops_user_databases_then_restores_without_drop(self):
        calls = self.restore('bike4mind\n', '--yes')
        self.assertEqual([kind(c) for c in calls],
                         ['up', 'server-info', 'mongosh', 'mc ls', 'mongosh', 'mongorestore', 'createbuckets', 'mc mirror', 'mc ls'])
        self.assertIn('print(names.join', calls[2][-1])
        self.assertNotIn('dropDatabase', calls[2][-1])
        self.assertIn(DROP_ACTION, calls[4][-1])
        self.assertIn('new Mongo(process.env.' + sb.URI_ENV, calls[4][-1])
        assert_mongo_steps_wired(self, calls, self.kwargs)
        self.assertNotIn('--drop', calls[5][-1])
        self.assertIn('--remove', calls[7][-1])

    def test_populated_minio_alone_aborts_before_any_write(self):
        with self.assertRaisesRegex(SystemExit, 'objects in b-fab_file_bucket'):
            self.restore('', stored={'b-fab_file_bucket': 3})
        self.assertEqual([kind(c) for c in self.calls], ['up', 'server-info', 'mongosh', 'mc ls'])

    def test_yes_with_only_minio_populated_removes_extra_objects(self):
        calls = self.restore('', '--yes', stored={'b-fab_file_bucket': 3})
        self.assertNotIn('mongosh', [kind(c) for c in calls][4:5])
        self.assertIn('--remove', calls[-2][-1])

    def test_count_mismatch_after_restore_fails(self):
        with self.assertRaisesRegex(SystemExit, 'verification failed.*b-fab_file_bucket'):
            self.restore(after={'b-fab_file_bucket': 1})

    def test_count_script_and_parse(self):
        script = sb.count_script(['a b', 'c'])
        self.assertIn("local/'a b'", script)
        self.assertIn('|| exit 1', script)
        self.assertNotIn('| wc', script)
        self.assertEqual(sb.parse_counts("a b 3\nc 0\n"), {'a b': 3, 'c': 0})

    def run_count_script(self, stub, buckets):
        with tempfile.TemporaryDirectory() as tmp:
            mc = Path(tmp) / 'mc'
            mc.write_text('#!/bin/sh\n' + stub)
            mc.chmod(0o755)
            env = {**os.environ, 'PATH': f'{tmp}:{os.environ["PATH"]}'}
            return subprocess.run(['sh', '-c', sb.count_script(buckets)], env=env,
                                  capture_output=True, text=True)

    def count_stub(self, listing=''):
        return ("case \"$1\" in alias) exit 0;; ls) "
                "if [ \"$2\" = --json ]; then "
                "echo '{\"status\":\"success\",\"type\":\"folder\",\"key\":\"there/\"}'; "
                "else " + listing + "; fi;; esac\n")

    def test_count_script_counts_existing_and_missing_buckets(self):
        listing = "printf '%s\\n' " + shlex.quote('\n'.join(json.dumps({
            'status': 'success', 'type': 'file', 'key': key,
        }) for key in ['a', 'nested/b', 'line\nbreak']))
        result = self.run_count_script(self.count_stub(listing), ['there', 'gone'])
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(sb.parse_counts(result.stdout), {'there': 3, 'gone': 0})

    def test_count_script_counts_empty_existing_bucket(self):
        result = self.run_count_script(self.count_stub(':'), ['there'])
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(sb.parse_counts(result.stdout), {'there': 0})

    def test_count_script_fails_when_listing_errors(self):
        result = self.run_count_script(self.count_stub('exit 1'), ['there'])
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(sb.parse_counts(result.stdout), {})

    def test_count_script_fails_when_bucket_discovery_errors(self):
        for error in ['AccessDenied', 'connection refused', 'timeout']:
            with self.subTest(error=error):
                stub = 'case "$1" in alias) exit 0;; ls) echo ' + shlex.quote(error) + ' >&2; exit 1;; esac'
                result = self.run_count_script(stub, ['there'])
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual(result.stdout, '')
                self.assertIn(error, result.stderr)

    def test_count_script_rejects_invalid_json_and_error_records(self):
        for output in ['garbage', '{"status":"error"}', '{"status":"success","type":"unknown"}']:
            with self.subTest(output=output):
                result = self.run_count_script(self.count_stub('echo ' + shlex.quote(output)), ['there'])
                self.assertNotEqual(result.returncode, 0)

    def test_count_parser_rejects_missing_duplicate_and_malformed_counts(self):
        for output in ['', 'there 0\nthere 1', 'there -1', 'noise', 'other 0', 'there \u00b2']:
            with self.subTest(output=output), self.assertRaises(ValueError):
                sb.parse_counts(output, ['there'])

    def test_incomplete_count_output_aborts_before_restore(self):
        dest, buckets = make_backup_dir(self)
        calls, fake_run = recorder(counts=[{}])
        args = sb.parser().parse_args(['restore', '--from', str(dest)])
        with mock.patch.object(sb, 'load', return_value=(['docker', 'compose'], buckets, ENV)), \
                mock.patch.object(sb, 'run', side_effect=fake_run), \
                self.assertRaisesRegex(ValueError, 'every configured bucket'):
            sb.restore(args)
        self.assertNotIn('mongorestore', [kind(cmd) for cmd in calls])

    def test_count_script_fails_when_alias_fails(self):
        result = self.run_count_script('exit 1\n', ['there'])
        self.assertNotEqual(result.returncode, 0)

    def test_tampered_backup_aborts_before_touching_the_target(self):
        dest, _ = make_backup_dir(self)
        (dest / sb.MONGO_ARCHIVE).write_bytes(b'tampered')
        with self.assertRaisesRegex(ValueError, 'checksum'):
            self.restore(dest=dest)
        self.assertEqual(self.calls, [])

    def test_restore_mounts_objects_read_only_without_user_override(self):
        mc = self.restore()[-1]
        self.assertTrue(any(part.endswith('/objects:/backup:ro') for part in mc), mc)
        self.assertNotIn('--user', mc)

    def test_older_backup_restores_into_newer_server(self):
        calls = self.restore(target={**SERVER_7, 'version': '8.0.38', 'fcv': '7.0'})
        self.assertIn('mongorestore', [kind(c) for c in calls])

    def test_newer_backup_refused_before_any_write(self):
        with self.assertRaisesRegex(SystemExit, 'newer than the target 7.0.48.*--allow-newer-backup'):
            self.restore(backup_server={'version': '8.0.38', 'fcv': '8.0'})
        self.assertEqual([kind(c) for c in self.calls], ['up', 'server-info'])

    def test_newer_backup_allowed_with_flag(self):
        with mock.patch('sys.stderr'):
            calls = self.restore('', '--allow-newer-backup', backup_server={'version': '8.0.38', 'fcv': '8.0'})
        self.assertIn('mongorestore', [kind(c) for c in calls])

    def test_older_backup_refused_when_major_and_fcv_differ(self):
        target = {**SERVER_7, 'version': '8.0.38', 'fcv': '8.0'}
        with self.assertRaisesRegex(SystemExit, 'backup is from MongoDB 7.0.48.*--allow-version-mismatch'):
            self.restore(target=target)
        self.assertEqual([kind(c) for c in self.calls], ['up', 'server-info'])

    def test_older_backup_allowed_with_mismatch_flag(self):
        with mock.patch('sys.stderr'):
            calls = self.restore('', '--allow-version-mismatch', target={**SERVER_7, 'version': '8.0.38', 'fcv': '8.0'})
        self.assertIn('mongorestore', [kind(c) for c in calls])

    def test_newer_flag_does_not_override_older_backup(self):
        with self.assertRaisesRegex(SystemExit, '--allow-version-mismatch'):
            self.restore('', '--allow-newer-backup', target={**SERVER_7, 'version': '8.0.38', 'fcv': '8.0'})

    def test_mismatch_flag_also_overrides_newer_backup(self):
        with mock.patch('sys.stderr'):
            calls = self.restore('', '--allow-version-mismatch', backup_server={'version': '8.0.38', 'fcv': '8.0'})
        self.assertIn('mongorestore', [kind(c) for c in calls])

    def test_unrecorded_backup_refused_into_other_major_and_fcv(self):
        with mock.patch('sys.stderr'), self.assertRaisesRegex(SystemExit, 'unrecorded MongoDB version, assumed to be 7.0'):
            self.restore(backup_server=None, target={**SERVER_7, 'version': '8.0.38', 'fcv': '8.0'})
        self.assertEqual([kind(c) for c in self.calls], ['up', 'server-info'])

    def test_unrecorded_backup_allowed_with_mismatch_flag(self):
        with mock.patch('sys.stderr'):
            calls = self.restore('', '--allow-version-mismatch', backup_server=None,
                                 target={**SERVER_7, 'version': '8.0.38', 'fcv': '8.0'})
        self.assertIn('mongorestore', [kind(c) for c in calls])

    def test_backup_without_recorded_version_warns_and_restores(self):
        with mock.patch('sys.stderr') as stderr:
            calls = self.restore(backup_server=None)
        self.assertIn('mongorestore', [kind(c) for c in calls])
        self.assertIn('assumed to be 7.0', ''.join(str(c) for c in stderr.write.call_args_list))


class Backup(unittest.TestCase):
    def backup(self, dest, fail_on=None):
        _, buckets = sb.resolve_targets(config())
        calls = []
        self.cmds = []
        self.kwargs = []

        def fake_run(cmd, **kwargs):
            calls.append(kind(cmd))
            self.cmds.append(cmd)
            self.kwargs.append(kwargs)
            if fail_on and kind(cmd) == fail_on:
                raise subprocess.CalledProcessError(3, cmd)
            if kind(cmd) == 'mongodump':
                kwargs['stdout'].write(b'dump')
            if kind(cmd) == 'server-info':
                return subprocess.CompletedProcess(cmd, 0, stdout=json.dumps(SERVER_7))
            return subprocess.CompletedProcess(cmd, 0)

        args = sb.parser().parse_args(['backup', '--dest', str(dest)])
        with mock.patch.object(sb, 'load', return_value=(['docker', 'compose'], buckets, ENV)), \
                mock.patch.object(sb, 'run', side_effect=fake_run):
            try:
                sb.backup(args)
            finally:
                self.calls = calls

    def tempdir(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        return Path(tmp.name)

    def test_dumps_mongo_before_mirroring_and_writes_manifest(self):
        dest = self.tempdir() / 'b'
        self.backup(dest)
        self.assertEqual(self.calls, ['server-info', 'mongodump', 'mc mirror'])
        assert_mongo_steps_wired(self, self.cmds, self.kwargs)
        manifest = json.loads((dest / 'manifest.json').read_text())
        self.assertEqual(manifest['mongo_server'], {'version': '7.0.48', 'fcv': '7.0'})

    def test_missing_git_still_writes_manifest(self):
        dest = self.tempdir() / 'b'
        real_run = subprocess.run

        def no_git(cmd, **kwargs):
            if cmd[0] == 'git':
                raise FileNotFoundError('git')
            return real_run(cmd, **kwargs)

        with mock.patch.object(subprocess, 'run', side_effect=no_git), mock.patch('sys.stderr'):
            self.backup(dest)
        self.assertIsNone(json.loads((dest / 'manifest.json').read_text())['revision'])

    def test_destination_is_private(self):
        dest = self.tempdir() / 'b'
        self.backup(dest)
        self.assertEqual(stat.S_IMODE(dest.stat().st_mode), 0o700)

    def test_existing_empty_destination_is_made_private(self):
        dest = self.tempdir()
        dest.chmod(0o755)
        self.backup(dest)
        self.assertEqual(stat.S_IMODE(dest.stat().st_mode), 0o700)

    def test_non_empty_destination_refused(self):
        dest = self.tempdir()
        (dest / 'old').write_text('x')
        with self.assertRaisesRegex(SystemExit, 'non-empty'):
            self.backup(dest)
        self.assertEqual(self.calls, [])

    def test_backup_mounts_objects_writable_as_invoking_user(self):
        self.backup(self.tempdir() / 'b')
        mc = self.cmds[-1]
        self.assertFalse(any(part.endswith(':ro') for part in mc), mc)
        self.assertIn('--user', mc)

    def test_failure_names_step_and_incomplete_directory(self):
        dest = self.tempdir() / 'b'
        with self.assertRaisesRegex(SystemExit, r'mongodump failed \(exit 3\); .* is incomplete'):
            self.backup(dest, fail_on='mongodump')


class Redaction(unittest.TestCase):
    URI_ERROR = 'Failed: can\'t create session: failed to connect to mongodb://root:p4ss@localhost:27017/?authSource=app: timeout\n'

    def streamed(self, code, exit_code=0):
        """Run a real child that writes `code`'s stderr; return (raised, stderr as printed)."""
        script = f'import sys; sys.stderr.buffer.write({code}); sys.stderr.flush(); sys.exit({exit_code})'
        with mock.patch('sys.stderr') as err:
            try:
                sb.step('mongodump', [sys.executable, '-c', script], redact_stderr=True)
                raised = None
            except SystemExit as error:
                raised = str(error)
        return raised, ''.join(c.args[0] for c in err.write.call_args_list)

    def test_redact_masks_password_keeps_the_rest(self):
        self.assertEqual(sb.redact(self.URI_ERROR),
                         'Failed: can\'t create session: failed to connect to mongodb://root:***@localhost:27017/?authSource=app: timeout\n')
        self.assertEqual(sb.redact(None), '')

    def test_failed_step_prints_redacted_stderr(self):
        raised, printed = self.streamed(repr(self.URI_ERROR.encode()), 1)
        self.assertRegex(raised, r'mongodump failed \(exit 1\)')
        self.assertIn('authSource=app', printed)
        self.assertNotIn('p4ss', printed)

    def test_successful_step_prints_redacted_stderr(self):
        raised, printed = self.streamed(repr(('dumped 1 oplog entry ' + self.URI_ERROR).encode()))
        self.assertIsNone(raised)
        self.assertIn('dumped 1 oplog entry', printed)
        self.assertNotIn('p4ss', printed)

    def test_non_utf8_output_does_not_raise(self):
        raised, printed = self.streamed(repr(b'ok \xff\xfe done\n'))
        self.assertIsNone(raised)
        self.assertIn('done', printed)

    def test_stderr_is_streamed_not_buffered_until_exit(self):
        seen = []
        # a line must reach the printer while the child is still running
        with mock.patch('builtins.print', side_effect=lambda *a, **k: seen.append(a[0])) as printer:
            proc = mock.MagicMock()
            proc.stderr = iter(['one\n', 'two\n'])
            proc.stdout = None

            def wait():
                self.assertEqual(seen, ['one\n', 'two\n'])  # printed before wait() returns
                return 0
            proc.wait.side_effect = wait
            proc.__enter__.return_value = proc
            with mock.patch.object(subprocess, 'Popen', return_value=proc):
                sb.run(['x'], redact_stderr=True)
        self.assertEqual(seen, ['one\n', 'two\n'])


NOW = datetime.datetime(2026, 12, 7, 12, 0, tzinfo=datetime.timezone.utc)
FRESH = {'finished': '2026-12-07T11:00:00+00:00', 'mongo_server': {'version': '7.0.48', 'fcv': '7.0'}}


class Versions(unittest.TestCase):
    def test_major(self):
        self.assertEqual(sb.major('7.0.48'), '7.0')
        self.assertEqual(sb.major('8.0'), '8.0')
        for bad in ('', None, 'latest', '7', 'v8.0.1'):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                sb.major(bad)

    def test_major_orders_numerically(self):
        self.assertGreater(sb.major_key('10.0.1'), sb.major_key('8.0.38'))

    def test_parse_utc_accepts_both_manifest_formats(self):
        self.assertEqual(sb.parse_utc('2026-12-07T11:00:00Z'), sb.parse_utc('2026-12-07T11:00:00+00:00'))
        with self.assertRaises(ValueError):
            sb.parse_utc('2026-12-07T11:00:00')


class Preflight(unittest.TestCase):
    def problems(self, server=None, manifest=None, target='8.0', max_age=24):
        manifest = {**FRESH, **(manifest or {})}
        return sb.preflight_problems({**SERVER_7, **(server or {})}, manifest.get('mongo_server'), manifest['finished'],
                                     target, NOW, max_age)

    def test_ready_7_0_server_with_fresh_backup_passes(self):
        self.assertEqual(self.problems(), [])

    def test_unsupported_target(self):
        self.assertRegex(self.problems(target='9.0')[0], 'No supported upgrade')

    def test_skipping_a_major_refused(self):
        self.assertRegex(' '.join(self.problems({'version': '6.0.20', 'fcv': '6.0'},
                                                {'mongo_server': {'version': '6.0.20', 'fcv': '6.0'}})),
                         'one major at a time')

    def test_already_upgraded_points_at_set_fcv(self):
        problems = self.problems({'version': '8.0.38'}, {'mongo_server': {'version': '8.0.38', 'fcv': '7.0'}})
        self.assertRegex(' '.join(problems), 'already running 8.0.38.*set-fcv')

    def test_old_feature_compatibility_version_refused(self):
        self.assertRegex(' '.join(self.problems({'fcv': '6.0'})), 'must be 7.0 before the image swap')

    def test_fcv_mid_transition_refused(self):
        self.assertRegex(' '.join(self.problems({'fcv': '6.0', 'fcvTarget': '7.0'})), 'mid-transition')

    def test_backup_without_server_version_refused(self):
        problems = self.problems(manifest={'mongo_server': None})
        self.assertRegex(' '.join(problems), 'does not record the MongoDB server version')

    def test_backup_from_other_server_version_refused(self):
        problems = self.problems(manifest={'mongo_server': {'version': '6.0.20', 'fcv': '6.0'}})
        self.assertRegex(' '.join(problems), 'taken on MongoDB 6.0.20')

    def test_stale_backup_refused_and_age_is_configurable(self):
        stale = {'finished': '2026-12-05T12:00:00+00:00'}
        self.assertRegex(' '.join(self.problems(manifest=stale)), '48.0h ago, older than 24h')
        self.assertEqual(self.problems(manifest=stale, max_age=72), [])

    def test_reports_every_problem_at_once(self):
        problems = self.problems({'fcv': '6.0'}, {'finished': '2026-11-01T00:00:00Z'})
        self.assertEqual(len(problems), 2)


class SetFcv(unittest.TestCase):
    SERVER_8 = {'version': '8.0.38', 'fcv': '7.0', 'fcvTarget': None, 'uptimeSeconds': 48 * 3600}

    def problems(self, server=None, target='8.0', burn_in=24):
        return sb.set_fcv_problems({**self.SERVER_8, **(server or {})}, target, burn_in)

    def test_after_burn_in_allowed(self):
        self.assertEqual(self.problems(), [])

    def test_before_burn_in_refused_unless_shortened(self):
        self.assertRegex(self.problems({'uptimeSeconds': 3600})[0], 'under the 24h burn-in')
        self.assertEqual(self.problems({'uptimeSeconds': 3600}, burn_in=0), [])

    def test_target_must_be_running_major(self):
        self.assertRegex(self.problems(SERVER_7)[0], 'running major 7.0, not 8.0')
        self.assertRegex(self.problems(target='7.0')[0], 'running major 8.0, not 7.0')

    def test_already_set(self):
        self.assertRegex(self.problems({'fcv': '8.0'})[0], 'already 8.0')

    def test_catching_up_an_older_fcv_skips_burn_in(self):
        self.assertEqual(self.problems({'version': '7.0.48', 'fcv': '6.0', 'uptimeSeconds': 10}, target='7.0'), [])

    def test_interrupted_transition_may_resume_without_burn_in(self):
        self.assertEqual(self.problems({'fcvTarget': '8.0', 'uptimeSeconds': 10}), [])


class UpgradeCommands(unittest.TestCase):
    def run_command(self, argv, server, backup_kwargs=None):
        dest, buckets = make_backup_dir(self, **(backup_kwargs or {}))
        servers = list(server) if isinstance(server, list) else [server]
        calls = []

        def fake_run(cmd, **kwargs):
            calls.append(cmd)
            if kind(cmd) == 'server-info':
                return subprocess.CompletedProcess(cmd, 0, stdout=json.dumps(servers.pop(0) if len(servers) > 1 else servers[0]))
            return subprocess.CompletedProcess(cmd, 0, stdout='ok')

        argv = [part.replace('{dest}', str(dest)) for part in argv]
        with mock.patch.object(sb, 'load', return_value=(['docker', 'compose'], buckets, ENV)), \
                mock.patch.object(sb, 'run', side_effect=fake_run), mock.patch('builtins.print'):
            try:
                sb.main(argv)
            finally:
                self.calls = calls
        return calls

    def test_preflight_passes_read_only(self):
        finished = datetime.datetime.now(datetime.timezone.utc).isoformat()
        calls = self.run_command(['upgrade-preflight', '--from', '{dest}'], SERVER_7, {'finished': finished})
        self.assertEqual([kind(c) for c in calls], ['server-info'])

    def test_preflight_lists_problems_and_fails(self):
        with self.assertRaisesRegex(SystemExit, 'Upgrade preflight failed:\n  - .*older than 24'):
            self.run_command(['upgrade-preflight', '--from', '{dest}'], SERVER_7, {'finished': '2020-01-01T00:00:00Z'})

    def test_preflight_rejects_tampered_backup_before_querying_mongo(self):
        dest, buckets = make_backup_dir(self)
        (dest / sb.MONGO_ARCHIVE).write_bytes(b'tampered')
        with mock.patch.object(sb, 'load', return_value=(['docker', 'compose'], buckets, ENV)), \
                mock.patch.object(sb, 'run') as run, self.assertRaisesRegex(SystemExit, 'checksum'):
            sb.main(['upgrade-preflight', '--from', str(dest)])
        run.assert_not_called()

    def test_set_fcv_without_yes_explains_and_writes_nothing(self):
        server = {**SetFcv.SERVER_8}
        with self.assertRaisesRegex(SystemExit, 'point of no return.*--yes'):
            self.run_command(['set-fcv', '--target', '8.0'], server)
        self.assertEqual([kind(c) for c in self.calls], ['server-info'])

    def test_set_fcv_refused_before_burn_in(self):
        with self.assertRaisesRegex(SystemExit, 'burn-in'):
            self.run_command(['set-fcv', '--target', '8.0', '--yes'], {**SetFcv.SERVER_8, 'uptimeSeconds': 60})
        self.assertEqual([kind(c) for c in self.calls], ['server-info'])

    def test_set_fcv_runs_confirmed_command_and_checks_result(self):
        before, after = {**SetFcv.SERVER_8}, {**SetFcv.SERVER_8, 'fcv': '8.0'}
        calls = self.run_command(['set-fcv', '--target', '8.0', '--yes'], [before, after])
        self.assertEqual([kind(c) for c in calls], ['server-info', 'mongosh', 'server-info'])
        self.assertIn('setFeatureCompatibilityVersion: "8.0", confirm: true', calls[1][-1])
        self.assertNotIn('root:', ' '.join(calls[1]))

    def test_set_fcv_fails_when_value_did_not_change(self):
        with self.assertRaisesRegex(SystemExit, 'is 7.0 after the command'):
            self.run_command(['set-fcv', '--target', '8.0', '--yes'], [SetFcv.SERVER_8, SetFcv.SERVER_8])

    def test_server_info_script_runs_in_mongosh(self):
        cmd = sb.mongo_server_info_cmd(['docker', 'compose'])
        self.assertIn('featureCompatibilityVersion: 1', cmd[-1])
        self.assertIn('new Mongo(process.env.' + sb.URI_ENV, cmd[-1])

    def test_server_info_rejects_garbage(self):
        for bad in ('', 'not json', json.dumps({'version': 'x', 'fcv': '7.0'})):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                sb.parse_server_info(bad)


if __name__ == '__main__':
    unittest.main()
