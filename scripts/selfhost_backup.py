#!/usr/bin/env python3
"""Back up and restore self-host Compose state: MongoDB plus every MinIO user-data bucket.

Online and logical: `mongodump --oplog` (point-in-time consistent) then `mc mirror`
per bucket. Also hosts the guarded MongoDB major upgrade: `upgrade-preflight` before the
image swap and `set-fcv` after burn-in (https://docs.bike4mind.com/self-host/operations#upgrading-mongodb). Mongo is dumped first, so an object may exist without a database row
(harmless); the reverse is rare and needs an object deleted or expired during the
backup window. Python stdlib only; see https://docs.bike4mind.com/self-host/operations#backup-and-restore.
"""

import argparse
import datetime
import hashlib
import json
import os
from pathlib import Path
import re
import shlex
import subprocess
import sys
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

BUCKET_KEYS = [
    'APP_FILES_BUCKET', 'EMAIL_INGESTION_BUCKET', 'FAB_FILE_BUCKET',
    'GENERATED_IMAGES_BUCKET', 'HISTORY_IMPORT_BUCKET',
    'PUBLISHED_ARTIFACTS_BUCKET', 'SLACK_EXPORT_BUCKET',
]
MONGO_ARCHIVE = 'mongo.archive.gz'
URI_ENV = 'B4M_BACKUP_MONGODB_URI'  # passed to docker by name; inside the container it is only read by shell builtins and a 0600 config file, never an argv
SYSTEM_DBS = {'admin', 'local', 'config'}
MONGO_HOST = 'mongo'
S3_HOST = 'minio'
MC_ALIAS = 'mc alias set local http://minio:9000 "$MINIO_ROOT_USER" "$MINIO_ROOT_PASSWORD" >/dev/null'
# MongoDB upgrades one major at a time, from a server whose featureCompatibilityVersion
# already equals its own major. Keep in sync with selfhost/kubernetes/backup.py.
UPGRADE_FROM = {'8.0': '7.0'}
DEFAULT_MAX_BACKUP_AGE_HOURS = 24
DEFAULT_BURN_IN_HOURS = 24


def resolve_targets(config):
    """Return (mongo_uri, {bucket_key: name}) from `docker compose config --format json`."""
    services = config['services']
    env = services['createbuckets'].get('environment') or {}
    buckets = {key: env.get(key) for key in BUCKET_KEYS}
    missing = [key for key, name in buckets.items() if not name]
    if missing:
        raise ValueError('Bucket names not configured: ' + ', '.join(missing))
    app_env = services.get('app', {}).get('environment') or {}
    uri = app_env.get('MONGODB_URI') or env.get('MONGODB_URI')
    if not uri:
        raise ValueError('MONGODB_URI is not configured')
    hosts = urlsplit(uri).netloc.rpartition('@')[2].split(',')
    if any(host.rsplit(':', 1)[0] != MONGO_HOST for host in hosts):
        raise ValueError(f'MONGODB_URI does not point at the Compose {MONGO_HOST} service; '
                         'back up external MongoDB with your provider tooling')
    endpoint = app_env.get('AWS_ENDPOINT_URL_S3') or env.get('AWS_ENDPOINT_URL_S3')
    if urlsplit(endpoint or '').hostname != S3_HOST:
        raise ValueError(f'AWS_ENDPOINT_URL_S3 is not the Compose {S3_HOST} service; '
                         'back up external object storage with your provider tooling')
    return uri, buckets


def instance_uri(uri):
    """Drop the database path: --oplog only works on a whole-instance dump.

    With credentials and no authSource, the path database is the auth database, so keep it.
    """
    parts = urlsplit(uri)
    query = parse_qsl(parts.query, keep_blank_values=True)
    database = parts.path.lstrip('/')
    if '@' in parts.netloc and database and 'authSource' not in dict(query):
        query.append(('authSource', database))
    return urlunsplit((parts.scheme, parts.netloc, '/', urlencode(query), ''))


def exec_cmd(compose, *inner):
    return [*compose, 'exec', '-T', '-e', URI_ENV, 'mongo', 'sh', '-c', *inner]


def with_config(tool):
    """Run `tool` with the URI read from a 0600 temp config file.

    printf is a shell builtin and sed gets the URI on stdin, so the password is never
    in the argv of a process in the container (visible to `ps` on the host).
    """
    return ("umask 077; f=$(mktemp); trap 'rm -f \"$f\"' EXIT; "
            f"printf \"uri: '%s'\\n\" \"$(printf %s \"${URI_ENV}\" | sed \"s/'/''/g\")\" > \"$f\"; "
            f'{tool} --config "$f"')


def mongodump_cmd(compose):
    return exec_cmd(compose, with_config('mongodump --oplog --archive --gzip'))


def mongorestore_cmd(compose):
    """Never --drop: it replaces the admin users mid-restore, and the oplog replay that
    follows then runs unauthenticated whenever the target's root user is not the dump's.
    Overwriting existing data drops the user databases first (mongo_drop_dbs_cmd)."""
    return exec_cmd(compose, with_config('mongorestore --oplogReplay --stopOnError --archive --gzip'))


def mongosh_cmd(compose, js):
    """mongosh connecting from the URI env var, so no credential reaches its argv."""
    script = f'const m = new Mongo(process.env.{URI_ENV}); {js}'
    return exec_cmd(compose, f'mongosh --nodb --quiet --eval {shlex.quote(script)}')


def user_dbs_cmd(compose, action):
    names = ('m.getDBNames().filter(n => !' + json.dumps(sorted(SYSTEM_DBS)) + '.includes(n))')
    return mongosh_cmd(compose, f'const names = {names}; {action}')


# runCommand throws on a failed command, so mongosh exits non-zero rather than printing partial info.
SERVER_INFO_JS = (
    "const a = m.getDB('admin'); "
    "const f = a.runCommand({getParameter: 1, featureCompatibilityVersion: 1}).featureCompatibilityVersion; "
    "print(JSON.stringify({version: a.runCommand({buildInfo: 1}).version, fcv: f.version, "
    "fcvTarget: f.targetVersion || null, uptimeSeconds: a.runCommand({serverStatus: 1}).uptime}))")


def mongo_server_info_cmd(compose):
    return mongosh_cmd(compose, SERVER_INFO_JS)


def set_fcv_cmd(compose, target):
    js = ("const r = m.getDB('admin').runCommand({setFeatureCompatibilityVersion: "
          f"{json.dumps(target)}, confirm: true}}); if (!r.ok) throw new Error(JSON.stringify(r)); print('ok')")
    return mongosh_cmd(compose, js)


def mongo_user_dbs_cmd(compose):
    return user_dbs_cmd(compose, 'print(names.join(","))')


def mongo_drop_dbs_cmd(compose):
    return user_dbs_cmd(compose, 'names.forEach(n => m.getDB(n).dropDatabase())')


def mc_cmd(compose, objects_dir, script, read_only):
    """Backup runs as the invoking user so the operator owns (and can rotate) the output."""
    mount = f'{objects_dir}:/backup' + (':ro' if read_only else '')
    user = [] if read_only else ['--user', f'{os.getuid()}:{os.getgid()}', '-e', 'MC_CONFIG_DIR=/tmp/.mc']
    return [*compose, 'run', '--rm', '--no-deps', *user, '-v', mount,
            '--entrypoint', '/bin/sh', 'createbuckets', '-ec', script]


def mirror_script(buckets, restore, remove=False):
    lines = [MC_ALIAS]
    for name in buckets:
        q = shlex.quote(name)
        if restore:
            lines.append(f'mc mirror --quiet --overwrite{" --remove" if remove else ""} /backup/{q} local/{q}')
        else:
            lines.append(f'mkdir -p /backup/{q} && mc mirror --quiet local/{q} /backup/{q}')
    return '; '.join(lines)


def count_script(buckets):
    """Count file objects, distinguishing absent buckets from failed storage reads."""
    lines = [f'{MC_ALIAS} || exit 1',
             'available=$(mc ls --json local/) || exit 1',
             "printf '%s\\n' \"$available\" | jq -se 'all(.[]; .status == \"success\" and .type == \"folder\")' >/dev/null || exit 1"]
    for name in buckets:
        q = shlex.quote(name)
        key = shlex.quote(name + '/')
        lines.append(
            f"if printf '%s\\n' \"$available\" | jq -se --arg key {key} 'any(.[]; .key == $key)' >/dev/null; then "
            f'out=$(mc ls --recursive --json local/{q}) || exit 1; '
            "count=$(printf '%s\\n' \"$out\" | jq -se 'if all(.[]; .status == \"success\" and "
            "(.type == \"file\" or .type == \"folder\")) then [.[] | select(.type == \"file\")] | length "
            "else error(\"Invalid object listing\") end') || exit 1; "
            f'printf "%s %s\\n" {q} "$count"; else printf "%s 0\\n" {q}; fi')
    return '; '.join(lines)


def parse_counts(text, buckets=None):
    counts = {}
    for line in (text or '').splitlines():
        name, _, number = line.rpartition(' ')
        if not name or not number.isascii() or not number.isdigit() or name in counts:
            raise ValueError('Invalid object count output')
        counts[name] = int(number)
    if buckets is not None and set(counts) != set(buckets):
        raise ValueError('Object count output does not cover every configured bucket')
    return counts


def count_files(directory):
    return sum(1 for p in Path(directory).rglob('*') if p.is_file())


def sha256(path):
    digest = hashlib.sha256()
    with open(path, 'rb') as handle:
        for chunk in iter(lambda: handle.read(1 << 20), b''):
            digest.update(chunk)
    return digest.hexdigest()


def utcnow():
    return datetime.datetime.now(datetime.timezone.utc).isoformat()


def build_manifest(dest, buckets, started, finished, revision, server):
    archive = Path(dest) / MONGO_ARCHIVE
    return {
        'version': 1, 'started': started, 'finished': finished, 'revision': revision,
        'mongo_server': {'version': server['version'], 'fcv': server['fcv']},
        'mongo': {'file': MONGO_ARCHIVE, 'bytes': archive.stat().st_size, 'sha256': sha256(archive)},
        'buckets': {name: {'objects': count_files(Path(dest) / 'objects' / name)}
                    for name in buckets.values()},
    }


def check_manifest(dest, buckets):
    """Load and verify a backup directory against the target stack's bucket set."""
    manifest = json.loads((Path(dest) / 'manifest.json').read_text())
    if manifest.get('version') != 1:
        raise ValueError('Unsupported manifest version')
    if set(manifest['buckets']) != set(buckets.values()):
        raise ValueError('Backup bucket set does not match the target configuration')
    if manifest['mongo']['file'] != MONGO_ARCHIVE:
        raise ValueError('Unexpected Mongo archive name in manifest')
    if sha256(Path(dest) / MONGO_ARCHIVE) != manifest['mongo']['sha256']:
        raise ValueError('Mongo archive checksum mismatch')
    for name, info in manifest['buckets'].items():
        directory = Path(dest) / 'objects' / name
        if not directory.is_dir():
            raise ValueError(f'Missing object directory for bucket {name}')
        if count_files(directory) != info['objects']:
            raise ValueError(f'Object count mismatch for bucket {name}')
    return manifest


def major(version):
    """'7.0.14' -> '7.0'. Raises on anything that is not a MongoDB version string."""
    found = re.match(r'^(\d+)\.(\d+)(?:\.|$)', str(version or ''))
    if not found:
        raise ValueError(f'Unrecognised MongoDB version: {version!r}')
    return f'{found[1]}.{found[2]}'


def major_key(version):
    return tuple(int(part) for part in major(version).split('.'))


def parse_server_info(text):
    info = json.loads(text)
    major(info['version'])
    return info


def parse_utc(stamp):
    """Manifest timestamps; 'Z' is spelled out for Python < 3.11."""
    parsed = datetime.datetime.fromisoformat(str(stamp).replace('Z', '+00:00'))
    if parsed.tzinfo is None:
        raise ValueError(f'Timestamp without a timezone: {stamp!r}')
    return parsed


def preflight_problems(server, backup_server, backup_finished, target, now, max_backup_age_hours):
    """Why upgrading this server to `target` is not safe yet; empty when it is.

    backup_server/backup_finished come from a backup manifest already verified against its artifacts.
    """
    source = UPGRADE_FROM.get(target)
    if source is None:
        return [f'No supported upgrade to MongoDB {target}; supported targets: {", ".join(sorted(UPGRADE_FROM))}']
    problems = []
    running = major(server['version'])
    if running == target:
        problems.append(f'MongoDB is already running {server["version"]}; the remaining step is set-fcv')
    elif running != source:
        problems.append(f'MongoDB {server["version"]} cannot upgrade to {target} directly; '
                        f'it must be running {source} first (one major at a time)')
    if server.get('fcvTarget'):
        problems.append(f'featureCompatibilityVersion is mid-transition to {server["fcvTarget"]}; finish or revert it first')
    elif running == source and server['fcv'] != source:
        problems.append(f'featureCompatibilityVersion is {server["fcv"]}, it must be {source} before the image swap: '
                        f'run set-fcv --target {source} --yes')
    if not backup_server:
        problems.append('The backup does not record the MongoDB server version; take a new backup with this tool')
    elif major(backup_server['version']) != running:
        problems.append(f'The backup was taken on MongoDB {backup_server["version"]}, not the running {server["version"]}; take a new backup')
    age = now - parse_utc(backup_finished)
    if age > datetime.timedelta(hours=max_backup_age_hours):
        problems.append(f'The backup finished {age.total_seconds() / 3600:.1f}h ago, older than {max_backup_age_hours}h; take a new backup')
    return problems


def set_fcv_problems(server, target, burn_in_hours):
    """Why raising featureCompatibilityVersion to `target` should not run yet; empty when it may.

    `target` must be the running major. Raising it to a major reached by an upgrade is the point
    of no return, so that waits for the burn-in; catching an older FCV up (e.g. 6.0 data on a
    7.0 server, before upgrading further) does not.
    """
    running = major(server['version'])
    if target != running:
        return [f'featureCompatibilityVersion can only be set to the running major {running}, not {target}']
    if server.get('fcvTarget'):
        return []  # resuming an interrupted transition is always allowed
    if server['fcv'] == target:
        return [f'featureCompatibilityVersion is already {target}']
    uptime = datetime.timedelta(seconds=server['uptimeSeconds'])
    if target in UPGRADE_FROM and uptime < datetime.timedelta(hours=burn_in_hours):
        return [f'MongoDB {server["version"]} has run for {uptime.total_seconds() / 3600:.1f}h, under the '
                f'{burn_in_hours}h burn-in; wait, or pass --burn-in-hours to shorten it']
    return []


def restore_version_problem(manifest, target_server):
    """Return (problem, newer) when mongorestore cannot be expected to work, else (None, False).

    A backup without a recorded version is treated as 7.0. A newer major is always a problem; an
    older one only when the target's featureCompatibilityVersion differs too.
    """
    recorded = manifest.get('mongo_server') or {'version': '7.0', 'fcv': '7.0'}
    described = (f'MongoDB {recorded["version"]} (featureCompatibilityVersion {recorded["fcv"]})'
                 if manifest.get('mongo_server') else 'an unrecorded MongoDB version, assumed to be 7.0')
    if major_key(recorded['version']) > major_key(target_server['version']):
        return (f'The backup is from {described}, newer than the target {target_server["version"]}; '
                f'restore into a {major(recorded["version"])} target, or pass --allow-newer-backup to try anyway'), True
    if major(recorded['version']) != major(target_server['version']) and recorded['fcv'] != target_server['fcv']:
        return (f'The backup is from {described}, but the target runs MongoDB {target_server["version"]} '
                f'(featureCompatibilityVersion {target_server["fcv"]}); mongorestore supports only the same major '
                f'version or featureCompatibilityVersion as the source. Restore into a {major(recorded["version"])} '
                'target, or pass --allow-version-mismatch to try anyway'), False
    return None, False
    if major_key(recorded['version']) > major_key(target_server['version']):
        return (f'The backup is from MongoDB {recorded["version"]} (featureCompatibilityVersion {recorded["fcv"]}), '
                f'newer than the target {target_server["version"]}; restore into a {major(recorded["version"])} '
                'target, or pass --allow-newer-backup to try anyway')
    return None


def run(cmd, env=None, redact_stderr=False, **kwargs):
    """subprocess.run, or with redact_stderr, stream stderr line by line with URI passwords masked.

    Streaming keeps progress visible and survives an interrupt. A PIPE stdout is read after
    stderr closes, which is fine for the few bytes the mongosh helpers print.
    """
    if not redact_stderr:
        return subprocess.run(cmd, check=True, text=True, env=env, **kwargs)
    with subprocess.Popen(cmd, env=env, text=True, errors='replace', stderr=subprocess.PIPE, **kwargs) as proc:
        for line in proc.stderr:
            print(redact(line), end='', file=sys.stderr, flush=True)
        stdout = proc.stdout.read() if proc.stdout else None
        code = proc.wait()
    if code:
        raise subprocess.CalledProcessError(code, cmd, output=stdout)
    return subprocess.CompletedProcess(cmd, code, stdout=stdout)


URI_PASSWORD = re.compile(r'(mongodb(?:\+srv)?://[^:/@\s]+:)[^@\s]*@')


def redact(text):
    """Database tools echo the full connection URI in some errors."""
    return URI_PASSWORD.sub(r'\1***@', text or '')


def step(name, cmd, **kwargs):
    try:
        return run(cmd, **kwargs)
    except subprocess.CalledProcessError as error:
        raise SystemExit(f'{name} failed (exit {error.returncode})') from None


def load(args):
    compose = ['docker', 'compose']
    for file in args.file or ['compose.selfhost.yaml']:
        compose += ['-f', file]
    if args.env_file:
        compose += ['--env-file', args.env_file]
    if args.project_name:
        compose += ['-p', args.project_name]
    for profile in args.profile:
        compose += ['--profile', profile]
    config = json.loads(step('compose config', [*compose, 'config', '--format', 'json'], stdout=subprocess.PIPE).stdout)
    uri, buckets = resolve_targets(config)
    return compose, buckets, {**os.environ, URI_ENV: instance_uri(uri)}


def source_revision():
    """Git revision of this tool, or None (tarball install, no git) with a warning."""
    try:
        done = subprocess.run(['git', 'rev-parse', 'HEAD'], cwd=Path(__file__).parent,
                              capture_output=True, text=True, check=True)
        return done.stdout.strip() or None
    except (OSError, subprocess.CalledProcessError):
        print('Warning: git revision unavailable; manifest records none.', file=sys.stderr)
        return None


def server_info(compose, env):
    out = step('mongo server info', mongo_server_info_cmd(compose), redact_stderr=True, env=env, stdout=subprocess.PIPE).stdout
    return parse_server_info(out)


def backup(args):
    compose, buckets, env = load(args)
    dest = Path(args.dest).resolve()
    if dest.exists() and any(dest.iterdir()):
        raise SystemExit(f'Refusing to write into non-empty {dest}')
    dest.mkdir(mode=0o700, parents=True, exist_ok=True)
    dest.chmod(0o700)  # the archive holds the whole database, including credential hashes
    (dest / 'objects').mkdir(mode=0o700)
    started = utcnow()
    try:
        server = server_info(compose, env)
        with open(dest / MONGO_ARCHIVE, 'wb') as out:
            step('mongodump', mongodump_cmd(compose), redact_stderr=True, env=env, stdout=out)
        step('object mirror', mc_cmd(compose, dest / 'objects', mirror_script(buckets.values(), restore=False), False), env=env)
    except SystemExit as error:
        raise SystemExit(f'{error}; {dest} is incomplete, remove it before retrying') from None
    revision = source_revision()
    manifest = build_manifest(dest, buckets, started, utcnow(), revision, server)
    (dest / 'manifest.json').write_text(json.dumps(manifest, indent=2) + '\n')
    print(f'Backup complete: {dest}')
    print('Not included: .env.selfhost. Store it (especially SECRET_ENCRYPTION_KEY) separately and securely.')


def restore(args):
    compose, buckets, env = load(args)
    dest = Path(args.source).resolve()
    manifest = check_manifest(dest, buckets)
    step('start mongo and minio', [*compose, 'up', '-d', '--no-deps', '--wait', 'mongo', 'minio'])
    target_server = server_info(compose, env)
    if not manifest.get('mongo_server'):
        print('Warning: the backup does not record its MongoDB version (taken before version tracking); '
              'it is assumed to be 7.0.', file=sys.stderr)
    problem, newer = restore_version_problem(manifest, target_server)
    if problem and not (args.allow_version_mismatch or (newer and args.allow_newer_backup)):
        raise SystemExit(problem)
    if problem:
        print(f'Warning: {problem}', file=sys.stderr)
    existing = step('target check', mongo_user_dbs_cmd(compose), redact_stderr=True, env=env, stdout=subprocess.PIPE).stdout.strip()
    objects = dest / 'objects'

    def target_counts():
        script = count_script(buckets.values())
        out = step('count objects', mc_cmd(compose, objects, script, True), env=env, stdout=subprocess.PIPE).stdout
        return parse_counts(out, buckets.values())

    stored = [name for name, count in target_counts().items() if count]
    if (existing or stored) and not args.yes:
        found = existing or 'objects in ' + ', '.join(stored)
        raise SystemExit(f'Target already has data ({found}); restore into a fresh project or pass --yes to overwrite')
    if existing:
        step('drop user databases', mongo_drop_dbs_cmd(compose), redact_stderr=True, env=env)
    with open(dest / MONGO_ARCHIVE, 'rb') as archive:
        step('mongorestore', mongorestore_cmd(compose), redact_stderr=True, env=env, stdin=archive)
    step('createbuckets', [*compose, 'run', '--rm', '--no-deps', 'createbuckets'], env=env)  # buckets, webhooks, lifecycle
    script = mirror_script(buckets.values(), restore=True, remove=args.yes)
    step('object mirror', mc_cmd(compose, objects, script, True), env=env)
    restored = target_counts()
    wrong = {name: (info['objects'], restored.get(name)) for name, info in manifest['buckets'].items()
             if restored.get(name) != info['objects']}
    if wrong:
        detail = ', '.join(f'{name} (backup {want}, target {got})' for name, (want, got) in wrong.items())
        raise SystemExit(f'Restore verification failed, object counts differ: {detail}')
    print(f'Restore complete from {dest}')


def upgrade_preflight(args):
    compose, buckets, env = load(args)
    manifest = check_manifest(Path(args.source).resolve(), buckets)
    server = server_info(compose, env)
    now = datetime.datetime.now(datetime.timezone.utc)
    problems = preflight_problems(server, manifest.get('mongo_server'), manifest['finished'], args.target, now,
                                  args.max_backup_age_hours)
    if problems:
        raise SystemExit('Upgrade preflight failed:\n' + '\n'.join(f'  - {p}' for p in problems))
    print(f'Upgrade preflight passed: MongoDB {server["version"]} (featureCompatibilityVersion {server["fcv"]}), '
          f'verified backup {args.source} from {manifest["finished"]}.')
    print(f'Next: switch the mongo image to {args.target} and run `up -d`. Do not run set-fcv until the burn-in is over.')


def set_fcv(args):
    compose, _, env = load(args)
    server = server_info(compose, env)
    problems = set_fcv_problems(server, args.target, args.burn_in_hours)
    if problems:
        raise SystemExit('set-fcv refused:\n' + '\n'.join(f'  - {p}' for p in problems))
    if not args.yes:
        raise SystemExit(f'Setting featureCompatibilityVersion {args.target} on MongoDB {server["version"]}. Raising it is '
                         'the point of no return: afterwards the previous image cannot start on this data, and a backup '
                         'taken before the upgrade is the only way back. Re-run with --yes to proceed.')
    step('setFeatureCompatibilityVersion', set_fcv_cmd(compose, args.target), redact_stderr=True, env=env, stdout=subprocess.PIPE)
    after = server_info(compose, env)
    if after['fcv'] != args.target or after.get('fcvTarget'):
        raise SystemExit(f'featureCompatibilityVersion is {after["fcv"]} after the command, expected {args.target}')
    print(f'featureCompatibilityVersion is now {args.target} on MongoDB {after["version"]}.')


def parser():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('-f', '--file', action='append', help='Compose file, repeatable (default: compose.selfhost.yaml)')
    p.add_argument('--env-file', default='.env.selfhost')
    p.add_argument('-p', '--project-name')
    p.add_argument('--profile', action='append', default=[])
    sub = p.add_subparsers(dest='command', required=True)
    b = sub.add_parser('backup', help='Dump Mongo and mirror all user-data buckets into an empty directory')
    b.add_argument('--dest', required=True)
    r = sub.add_parser('restore', help='Restore a backup directory into the selected project')
    r.add_argument('--from', dest='source', required=True)
    r.add_argument('--yes', action='store_true', help='Overwrite a target that already has data (Mongo or any bucket object): drops every non-system database and removes objects not in the backup')
    r.add_argument('--allow-newer-backup', action='store_true', help='Restore a backup taken on a newer MongoDB major than the target (unsupported; expect failure)')
    r.add_argument('--allow-version-mismatch', action='store_true', help='Restore a backup whose MongoDB major and featureCompatibilityVersion both differ from the target (unsupported; expect failure)')
    u = sub.add_parser('upgrade-preflight', help='Read-only: check the running MongoDB and a backup are ready for a major upgrade')
    u.add_argument('--from', dest='source', required=True, help='Backup directory taken on the running server')
    u.add_argument('--target', default='8.0', choices=sorted(UPGRADE_FROM))
    u.add_argument('--max-backup-age-hours', type=float, default=DEFAULT_MAX_BACKUP_AGE_HOURS)
    f = sub.add_parser('set-fcv', help='Set featureCompatibilityVersion (after an upgrade and its burn-in)')
    f.add_argument('--target', required=True, choices=sorted(set(UPGRADE_FROM) | set(UPGRADE_FROM.values())))
    f.add_argument('--burn-in-hours', type=float, default=DEFAULT_BURN_IN_HOURS,
                   help='Minimum mongod uptime on the new major before raising (default: %(default)s)')
    f.add_argument('--yes', action='store_true', help='Confirm: raising featureCompatibilityVersion cannot be undone')
    return p


def main(argv=None):
    args = parser().parse_args(argv)
    try:
        {'backup': backup, 'restore': restore, 'upgrade-preflight': upgrade_preflight,
         'set-fcv': set_fcv}[args.command](args)
    except (ValueError, KeyError, OSError) as error:
        raise SystemExit(f'Error: {error}') from None
    return 0


if __name__ == '__main__':
    sys.exit(main())
