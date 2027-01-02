"""Select desktop SemVer from release tags and first-parent commits that affect desktop inputs."""

import json
import os
from pathlib import Path
import posixpath
import re
import subprocess
from contextlib import contextmanager
from desktop_affected import affected, commit_affected
from desktop_whats_new import NO_USER_FACING_CHANGES, history_json, notes_markdown, version_notes


VERSION = re.compile(r'(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)')
# Retain the accidental release tag, but resume the beta line from its last 0.x release.
WITHDRAWN_BASELINES = {'desktop-v1.0.0'}
WITHDRAWN_SOURCE_RELEASES = {'desktop-v0.4.0', 'desktop-v0.5.0'}


def git(*args):
    return subprocess.check_output(['git', *args], text=True).strip()


def bump_level(message):
    header = message.splitlines()[0]
    match = re.match(r'([a-z]+)(?:\([^\n)]+\))?(!)?: .+', header)
    if (match and match[2]) or re.search(r'^BREAKING[ -]CHANGE: ', message, re.M):
        return 3
    if match and match[1] == 'feat':
        return 2
    if match and match[1] in {'docs', 'test', 'ci', 'style'}:
        return 0
    return 1


@contextmanager
def source_reader(ref):
    # Keep one Git process alive while following imports; per-file git show is expensive.
    with subprocess.Popen(['git', 'cat-file', '--batch'],
                          stdin=subprocess.PIPE, stdout=subprocess.PIPE) as process:
        def read_source(path):
            process.stdin.write(f'{ref}:{path}\n'.encode())
            process.stdin.flush()
            header = process.stdout.readline().split()
            if len(header) != 3 or header[1] != b'blob':
                raise ValueError(f'Expected source blob: {ref}:{path}')
            size = int(header[2])
            source = process.stdout.read(size)
            if len(source) != size or process.stdout.read(1) != b'\n':
                raise ValueError(f'Incomplete source blob: {ref}:{path}')
            return source.decode('utf-8')

        try:
            yield read_source
        finally:
            process.stdin.close()
            process.stdout.close()
        if process.wait():
            raise subprocess.CalledProcessError(process.returncode, process.args)


def workspace_targets(source, manifests, paths):
    # Type-only statements are erased at build, so they never ship in the bundle.
    source = re.sub(r'\b(?:import|export)\s+type\b[^;]*;', '', source)
    targets = []
    for specifier in re.findall(r'''(?:from\s*|import\s*\(\s*|require\s*\(\s*|import\s*)['"](@bike4mind/[^'"]+)['"]''', source):
        parts = specifier.split('/')
        folder = manifests.get('/'.join(parts[:2]))
        if not folder:
            continue
        if len(parts) == 2:
            # Bare imports expose a package barrel; retain its source conservatively.
            targets.extend(p for p in paths if p.startswith(folder + '/src/') and p.endswith(('.ts', '.tsx')))
        else:
            target = folder + '/src/' + '/'.join(parts[2:])
            targets.extend(p for p in (target + '.ts', target + '.tsx', target + '/index.ts') if p in paths)
    return targets


def shared_note_inputs(ref):
    paths = set(git('ls-tree', '-r', '--full-tree', '--name-only', ref).splitlines())
    with source_reader(ref) as read_source:
        manifests = {}
        for path in paths:
            if path.endswith('/package.json') and path.count('/') == 2 and path.startswith(('apps/', 'packages/', 'b4m-core/')):
                manifest = json.loads(read_source(path) or '{}')
                manifests[manifest.get('name', path)] = posixpath.dirname(path)
        pending = []
        for path in paths:
            if path.startswith('apps/desktop/src/') and path.endswith(('.ts', '.tsx')) and not path.endswith(('.test.ts', '.test.tsx')):
                source = read_source(path) or ''
                pending.extend(workspace_targets(source, manifests, paths))
        reachable = set()
        while pending:
            path = pending.pop()
            if path in reachable or path not in paths:
                continue
            reachable.add(path)
            source = read_source(path) or ''
            pending.extend(workspace_targets(source, manifests, paths))
            for specifier in re.findall(r'''(?:from\s*|import\s*\(\s*|require\s*\(\s*|import\s*)['"](\.[^'"]+)['"]''', source):
                target = posixpath.normpath(posixpath.join(posixpath.dirname(path), specifier))
                if target.endswith('.js'):
                    target = target[:-3]
                for candidate in (target, target + '.ts', target + '.tsx', target + '/index.ts'):
                    if candidate in paths:
                        pending.append(candidate)
                        break
        return reachable


# Commit types that never change what users get, even when they touch app files.
NON_SHIPPING = re.compile(r'(?:docs|test|ci|style|chore\(release\))(?:\(|:|!)')
# Shared paths whose changes Desktop users see or run: sign-in and chat transport, styling, and the
# model hub (the last three are also push triggers in .github/workflows/desktop-release.yml; keep
# them in sync). Server-heavy shared packages are left out: their changes ship with the next release.
DESKTOP_CLIENT_PATHS = ('b4m-core/client-auth/', 'packages/design-tokens/', 'b4m-core/local-models/',
                        'catalog/model-hub/', 'b4m-core/common/src/schemas/modelHub.ts')


def shipped_paths(sha):
    """Paths the commit changed, minus docs, tests and fixtures."""
    parents = git('rev-list', '--parents', '-n', '1', sha).split()
    paths = git('diff-tree', '--root', '--no-commit-id', '--name-only', '-r', '--no-renames',
                *([parents[1], sha] if len(parents) > 1 else [sha])).splitlines()
    return [path for path in paths
            if not (path.endswith(('.md', '.mdx', '.test.ts', '.test.tsx', '.spec.ts', '.spec.tsx'))
                    or '/__tests__/' in path or '/__fixtures__/' in path
                    or (posixpath.basename(path) == 'package.json' and path != 'apps/desktop/package.json'))]


def app_path(path):
    return (path.startswith(('apps/desktop/src/', 'apps/desktop/resources/', *DESKTOP_CLIENT_PATHS))
            or (path.startswith('apps/desktop/')
                and not posixpath.basename(path).startswith(('test_', 'test.', 'vitest.'))))


def note_relevant(sha, shared):
    return any(app_path(path) or path in shared for path in shipped_paths(sha))


def desktop_change(sha, subject):
    """A change Desktop users get: Desktop-scoped, or touching the app or DESKTOP_CLIENT_PATHS.

    The rule both for announcing a commit in What's new and for letting it start a release or a
    minor bump; any other commit that affects Desktop rides along as at most a patch.
    """
    if NON_SHIPPING.match(subject):
        return False
    return bool(re.match(r'[a-z]+\(desktop\)', subject)) or any(app_path(path) for path in shipped_paths(sha))


def release_level(message, is_desktop_change):
    """bump_level, capped at a patch for a commit desktop_change rejects."""
    level = bump_level(message)
    return level if is_desktop_change else min(level, 1)


def release_changes(previous, ref):
    """Desktop-affecting first-parent commits in `previous..ref` as (sha, subject, bump level)."""
    changes = []
    revisions = git('rev-list', '--first-parent', f'{previous}..{ref}') if previous else git('rev-list', '-n', '1', ref)
    for sha in revisions.splitlines():
        if commit_affected(sha):
            message = git('show', '-s', '--format=%B', sha)
            subject = message.splitlines()[0]
            changes.append((sha, subject, release_level(message, desktop_change(sha, subject))))
    return changes


def visible_commits(changes, shared):
    return [(sha, subject) for sha, subject, _ in changes
            if not NON_SHIPPING.match(subject)
            and note_relevant(sha, shared)]


def note_subjects(visible):
    """Subjects for What's new: the commits desktop_change accepts.

    A change that reaches Desktop only through shared code (a server feature in b4m-core) stays
    in the Commits list but is not announced to Desktop users.
    """
    return [subject for sha, subject in visible if desktop_change(sha, subject)]


def release_notes(version, previous, repository, destination):
    shared = shared_note_inputs('HEAD')
    if previous:
        shared |= shared_note_inputs(previous)
    changes = release_changes(previous, 'HEAD')
    reason = ['no semantic bump', 'patch', 'minor', 'major'][max((c[2] for c in changes), default=0)]
    if version.startswith('0.') and reason == 'major':
        reason = 'minor (breaking beta change)'
    if not previous:
        reason = 'initial package baseline'
    lines = [f'# Desktop {version}', '', f'Version selection: {reason}.', '']
    visible = visible_commits(changes, shared)
    # PR labels are not looked up yet; user_entry accepts them for a future `release-note: skip`.
    entries = version_notes(version, '', note_subjects(visible))['entries']
    lines.extend(["## What's new", '', notes_markdown(entries) or NO_USER_FACING_CHANGES, ''])
    if visible:
        lines.extend(['<details><summary>Commits</summary>', ''])
        lines.extend(f'- {subject} ([`{sha[:7]}`](https://github.com/{repository}/commit/{sha}))'
                     for sha, subject in visible)
        lines.extend(['', '</details>', ''])
    lines.extend(['', '## Installation', '',
                  'Run this in a terminal on macOS (Apple Silicon) or Linux (x64); rerun it to update:', '',
                  f'    curl -fsSL https://github.com/{destination}/releases/latest/download/install.sh | sh', '',
                  'Or download arm64.dmg for Apple Silicon, x64.AppImage for Linux, or setup.exe for Windows (one installer for x64 and ARM64). Intel Mac builds are temporarily paused.',
                  'The Windows installer is not code signed yet, so SmartScreen shows a warning on first run.',
                  'SHA256SUMS.txt contains installer and update metadata checksums.',
                  'In-app updates require an installed build configured with this feed. Older unsigned macOS builds require a manual signed installation.', ''])
    return '\n'.join(lines)


def release_history(version, date, subjects, releases, subjects_between, date_of, limit=4):
    """Notes for this release plus up to `limit` earlier ones, newest first.

    `subjects_between(previous_sha, sha)` and `date_of(sha)` are injected so the git lookups stay
    out of the logic; an older version that fails to compute is skipped, never fatal.
    """
    published = {}
    for release in releases:
        match = re.fullmatch(r'desktop-v(' + VERSION.pattern + r')', release['tag_name'])
        if (match and not release.get('draft') and not release.get('prerelease')
                and release['tag_name'] not in WITHDRAWN_BASELINES
                and match[1] != version and release.get('target_commitish')):
            published[match[1]] = release['target_commitish']
    ordered = sorted(published, key=lambda name: tuple(map(int, name.split('.'))), reverse=True)
    versions = [version_notes(version, date, subjects)]
    for index, name in enumerate(ordered[:limit]):
        sha = published[name]
        previous = published[ordered[index + 1]] if index + 1 < len(ordered) else None
        try:
            versions.append(version_notes(name, date_of(sha), subjects_between(previous, sha)))
        except Exception as error:  # an older version's notes must never fail the release
            print(f'Skipping notes for {name}: {error}')
    return versions


def split_orphans(releases, head):
    """Separate unpublished reservations left on an ancestor of HEAD by a run that never published them."""
    # Main runs share one concurrency group that never cancels, so the run that made such a
    # reservation has already finished; apps/desktop/scripts/test_release_workflow.py pins that group.
    kept, orphans = [], {}
    for release in releases:
        tag = release['tag_name']
        match = re.fullmatch(r'desktop-v(' + VERSION.pattern + r')', tag)
        if (release.get('draft') and tag not in WITHDRAWN_SOURCE_RELEASES
                and match and match[1].startswith('0.')):
            sha = git('rev-parse', f'{release["target_commitish"]}^{{commit}}')
            if sha != head and subprocess.run(['git', 'merge-base', '--is-ancestor', sha, head]).returncode == 0:
                orphans[tag] = sha
                continue
        kept.append(release)
    return kept, orphans


def select_version(releases, baseline, preview='', title='', run='', require_desktop_change=False):
    """Return (version, publish, previous, reclaim); reclaim is the commit an orphaned reservation of this version holds.

    With require_desktop_change (automatic runs on main), commits since the last release that only
    reach Desktop through shared code do not publish on their own; they ship with the next release.
    """
    if not VERSION.fullmatch(baseline) or not baseline.startswith('0.'):
        raise ValueError('Desktop baseline must be beta SemVer (0.minor.patch)')
    head = git('rev-parse', 'HEAD')
    orphans = {}
    if not preview:
        releases, orphans = split_orphans(releases, head)
    candidates = []
    for release in releases:
        tag = release['tag_name']
        match = re.fullmatch(r'desktop-v(' + VERSION.pattern + r')', tag)
        if match and not release['prerelease'] and tag not in WITHDRAWN_BASELINES:
            if not match[1].startswith('0.'):
                raise ValueError('Major desktop releases require an explicit beta policy change')
            candidates.append((tuple(map(int, match[1].split('.'))), tag, release))
    previous = ''
    if candidates:
        parts, previous, release = max(candidates, key=lambda candidate: (candidate[0], bool(candidate[2].get('draft'))))
        target = release['target_commitish'] if release.get('draft') else previous
        released_sha = git('rev-parse', f'{target}^{{commit}}')
        if release.get('draft'):
            # Draft releases do not create a tag ref until publication.
            previous = released_sha
        # Never reuse a version for a different commit or release an older checkout.
        subprocess.run(['git', 'merge-base', '--is-ancestor', released_sha, head], check=True)
        if released_sha == head and not preview:
            return '.'.join(map(str, parts)), not release.get('withdrawn', False), previous, ''
        if release.get('draft') and not preview:
            raise ValueError('Finish or remove the pending desktop draft release before publishing another commit')
        revision_range = f'{released_sha}..HEAD'
    else:
        parts = tuple(map(int, baseline.split('.')))
        revision_range = 'HEAD'

    level = 0
    desktop_changed = False
    if candidates:
        for sha in git('rev-list', '--first-parent', revision_range).splitlines():
            if commit_affected(sha):
                message = title if preview and sha == head else git('show', '-s', '--format=%B', sha)
                is_desktop_change = desktop_change(sha, message.splitlines()[0] if message else '')
                desktop_changed = desktop_changed or is_desktop_change
                level = max(level, release_level(message, is_desktop_change))
        if require_desktop_change and not preview and not desktop_changed:
            print('Only shared code changed since the last release; it ships with the next Desktop '
                  'release, or run this workflow manually to publish it now.')
            return '.'.join(map(str, parts)), False, previous, ''
        major, minor, patch = parts
        if level >= 2:
            parts = (major, minor + 1, 0)
        elif level == 1:
            parts = (major, minor, patch + 1)
        # A withdrawn release (marked prerelease) is not a baseline, but its tag still holds the version.
        occupied = {release['tag_name'] for release in releases}
        while level and f'desktop-v{".".join(map(str, parts))}' in occupied:
            parts = (parts[0], parts[1], parts[2] + 1)

    version = '.'.join(map(str, parts))
    if preview:
        if not re.fullmatch(r'[1-9]\d*', preview) or not re.fullmatch(r'[1-9]\d*', run):
            raise ValueError('Preview requires numeric PR and run numbers')
        version += f'-pr.{preview}.{run}'
    publish = bool(preview or not candidates or level)
    tag = f'desktop-v{version}'
    reclaim = orphans.get(tag, '') if publish and all(r['tag_name'] != tag for r in releases) else ''
    return version, publish, previous, reclaim


def published_release(repository, tag):
    """The published release holding this tag, or None. Drafts have no tag, so they are never returned."""
    result = subprocess.run(['gh', 'api', '--include', f'repos/{repository}/releases/tags/{tag}'],
                            stdout=subprocess.PIPE, text=True)
    if result.returncode == 0:
        return json.loads(re.split(r'\r?\n\r?\n', result.stdout, maxsplit=1)[1])
    if re.search(r'^HTTP/\S+ 404(?:\s|$)', result.stdout, re.M):
        return None
    raise RuntimeError(f'Could not check whether {tag} is published')


def add_unlisted_published(releases, source_tags, lookup):
    """Add published releases the release list left out, so their versions are not taken for orphans.

    GitHub's list can omit a release long after publication; `lookup` asks for the tag itself.
    """
    listed = {release['tag_name'] for release in releases if not release.get('draft')}
    found = []
    for tag in source_tags:
        if tag in listed or not re.fullmatch(r'desktop-v(' + VERSION.pattern + r')', tag):
            continue
        release = lookup(tag)
        if release:
            found.append({**release, 'target_commitish': git('rev-parse', f'{tag}^{{commit}}')})
    return [*releases, *found]


def with_reservations(releases, source_tags):
    known = {release['tag_name'] for release in releases}
    for tag in source_tags:
        if tag not in known and re.fullmatch(r'desktop-v(' + VERSION.pattern + r')', tag):
            withdrawn = tag in WITHDRAWN_SOURCE_RELEASES
            releases.append({'tag_name': tag, 'prerelease': False, 'draft': not withdrawn,
                             'withdrawn': withdrawn,
                             'target_commitish': git('rev-parse', f'{tag}^{{commit}}')})
    return releases


def current_history(version, previous, releases):
    def subjects_between(previous_sha, sha):
        shared = shared_note_inputs(sha)
        if previous_sha:
            shared |= shared_note_inputs(previous_sha)
        return note_subjects(visible_commits(release_changes(previous_sha, sha), shared))

    shared = shared_note_inputs('HEAD')
    if previous:
        shared |= shared_note_inputs(previous)
    current = note_subjects(visible_commits(release_changes(previous, 'HEAD'), shared))
    return release_history(version, git('show', '-s', '--format=%cs', 'HEAD'), current, releases,
                           subjects_between, lambda sha: git('show', '-s', '--format=%cs', sha))


def main():
    base = os.environ.get('CHANGE_BASE', '')
    if base and not affected(base, 'HEAD'):
        with open(os.environ['GITHUB_OUTPUT'], 'a') as output:
            output.write('release=false\n')
        print('No desktop dependency inputs changed; skipping packaging and publication.')
        return
    pages = json.loads(subprocess.check_output([
        'gh', 'api', '--paginate', '--slurp',
        f'repos/{os.environ["GITHUB_REPOSITORY"]}/releases?per_page=100',
    ], text=True))
    releases = [release for page in pages for release in page]
    # Source tags retain source ancestry while distribution tags belong to a separate repository.
    source_tags = git('tag', '--list', 'desktop-v*').splitlines()
    destination = os.environ['DESKTOP_RELEASE_REPOSITORY']
    if not destination or destination.lower() == os.environ['GITHUB_REPOSITORY'].lower():
        raise ValueError('A separate distribution repository is required')
    pages = json.loads(subprocess.check_output([
        'gh', 'api', '--paginate', '--slurp', f'repos/{destination}/releases?per_page=100',
    ], text=True))
    for page in pages:
        for release in page:
            if not re.fullmatch(r'desktop-v(' + VERSION.pattern + r')', release['tag_name']):
                continue
            # Missing source reservations are an error, never a fresh baseline.
            release['target_commitish'] = git('rev-parse', f'{release["tag_name"]}^{{commit}}')
            releases.append(release)
    releases = add_unlisted_published(releases, source_tags, lambda tag: published_release(destination, tag))
    releases = with_reservations(releases, source_tags)
    baseline = json.loads(Path('apps/desktop/package.json').read_text())['version']
    # A manual workflow_dispatch run publishes shared-only changes too; automatic pushes wait.
    version, publish, previous, reclaim = select_version(
        releases, baseline, os.environ.get('PR_NUMBER', ''),
        os.environ.get('PR_TITLE', ''), os.environ.get('GITHUB_RUN_NUMBER', ''),
        require_desktop_change=os.environ.get('GITHUB_EVENT_NAME') == 'push',
    )
    result = f'version={version}\nrelease={str(publish).lower()}\nprevious={previous}\nreclaim={reclaim}\n'
    Path('desktop-release-notes.md').write_text(
        release_notes(version, previous, os.environ['GITHUB_REPOSITORY'], destination))
    Path('whats-new.json').write_text(history_json(current_history(version, previous, releases)))
    with open(os.environ['GITHUB_OUTPUT'], 'a') as output:
        output.write(result)
    with open(os.environ['GITHUB_STEP_SUMMARY'], 'a') as summary:
        summary.write(f'Desktop version: `{version}`. Build required: `{publish}`.\n')
        if reclaim:
            summary.write(f'Reusing `{version}`: its reservation on `{reclaim[:7]}` was never published, '
                          'so publishing discards that draft and moves the source tag to this commit.\n')
    print(result)


if __name__ == '__main__':
    main()
