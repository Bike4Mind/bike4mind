import os
import json
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

from desktop_release_version import (add_unlisted_published, bump_level, current_history, desktop_change, note_relevant,
                                     published_release, release_notes, select_version, shared_note_inputs, with_reservations)


class DesktopVersionTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.cwd = os.getcwd()
        os.chdir(self.temp.name)
        self.git('init', '-q')
        self.git('config', 'user.email', 'test@example.com')
        self.git('config', 'user.name', 'Test')
        Path('apps/desktop').mkdir(parents=True)
        Path('apps/desktop/package.json').write_text('{"name":"@bike4mind/desktop"}')
        Path('package.json').write_text('{}')
        Path('pnpm-lock.yaml').write_text(json.dumps({'lockfileVersion': '9.0',
            'importers': {'.': {}, 'apps/desktop': {}}, 'snapshots': {}, 'packages': {}}))
        self.commit('feat(desktop): initial app')
        self.git('tag', 'desktop-v0.1.0')
        self.releases = [{'tag_name': 'desktop-v0.1.0', 'prerelease': False}]

    def tearDown(self):
        os.chdir(self.cwd)
        self.temp.cleanup()

    def git(self, *args):
        return subprocess.check_output(['git', *args], text=True).strip()

    def commit(self, message, path='apps/desktop/src/app.ts'):
        file = Path(path)
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_text(file.read_text() + 'change\n' if file.exists() else 'change\n')
        self.git('add', '.')
        self.git('commit', '-qm', message)

    def test_initial_release_uses_package_baseline(self):
        self.assertEqual(select_version([], '0.1.0')[:2], ('0.1.0', True))

    def test_same_commit_reuses_version_including_draft(self):
        self.assertEqual(select_version(self.releases, '0.1.0')[:2], ('0.1.0', True))

    def test_draft_without_tag_reuses_reserved_version(self):
        self.commit('feat(desktop): feature')
        self.releases.append({'tag_name': 'desktop-v0.2.0', 'prerelease': False,
                              'draft': True, 'target_commitish': self.git('rev-parse', 'HEAD')})
        version, publish, previous, reclaim = select_version(self.releases, '0.1.0')
        self.assertEqual((version, publish, reclaim), ('0.2.0', True, ''))
        self.assertEqual(previous, self.git('rev-parse', 'HEAD'))
        self.assertNotIn('desktop-v0.2.0', self.git('tag', '--list').splitlines())
        self.assertIn('# Desktop 0.2.0', release_notes(version, previous, 'example/repo', 'example/dist'))

    def test_initial_untagged_draft_can_generate_notes(self):
        self.git('tag', '-d', 'desktop-v0.1.0')
        releases = [{'tag_name': 'desktop-v0.1.0', 'prerelease': False,
                     'draft': True, 'target_commitish': self.git('rev-parse', 'HEAD')}]
        version, publish, previous, _ = select_version(releases, '0.1.0')
        self.assertEqual((version, publish), ('0.1.0', True))
        self.assertEqual(self.git('tag', '--list'), '')
        self.assertIn('# Desktop 0.1.0', release_notes(version, previous, 'example/repo', 'example/dist'))

    def test_distribution_draft_wins_over_source_tag_reservation(self):
        self.releases.append({'tag_name': 'desktop-v0.1.0', 'prerelease': False,
                              'draft': True, 'target_commitish': self.git('rev-parse', 'HEAD')})
        self.assertEqual(select_version(self.releases, '0.1.0')[1:3], (True, self.git('rev-parse', 'HEAD')))

    def test_orphaned_draft_beside_a_published_release_is_never_reclaimed(self):
        self.releases.append({'tag_name': 'desktop-v0.1.0', 'prerelease': False,
                              'draft': True, 'target_commitish': self.git('rev-parse', 'HEAD')})
        self.commit('fix(desktop): next change')
        self.assertEqual(select_version(self.releases, '0.1.0'), ('0.1.1', True, 'desktop-v0.1.0', ''))

    def test_pending_reservation_at_head_is_retried_not_reclaimed(self):
        self.commit('fix(desktop): reserved build')
        self.git('tag', 'desktop-v0.1.1')
        releases = with_reservations(self.releases, ['desktop-v0.1.0', 'desktop-v0.1.1'])
        head = self.git('rev-parse', 'HEAD')
        self.assertEqual(select_version(releases, '0.1.0'), ('0.1.1', True, head, ''))

    def test_orphaned_source_reservation_is_reclaimed_at_head(self):
        self.commit('feat(desktop): reserved build')
        orphan = self.git('rev-parse', 'HEAD')
        self.git('tag', 'desktop-v0.2.0')
        releases = with_reservations(self.releases, ['desktop-v0.1.0', 'desktop-v0.2.0'])
        self.commit('fix(desktop): next commit')
        version, publish, previous, reclaim = select_version(releases, '0.1.0')
        self.assertEqual((version, publish, previous, reclaim), ('0.2.0', True, 'desktop-v0.1.0', orphan))
        notes = release_notes(version, previous, 'example/repo', 'example/dist')
        self.assertIn('feat(desktop): reserved build', notes)
        self.assertIn('fix(desktop): next commit', notes)

    def test_published_release_missing_from_the_list_is_never_reclaimed(self):
        self.commit('feat(desktop): published build')
        published = self.git('rev-parse', 'HEAD')
        self.git('tag', 'desktop-v0.2.0')
        self.commit('fix(desktop): next commit')
        tags = ['desktop-v0.1.0', 'desktop-v0.2.0']
        draft = {'tag_name': 'desktop-v0.2.0', 'prerelease': False, 'draft': True, 'target_commitish': published}
        for listed in ([], [draft]):
            with self.subTest(listed=listed):
                looked_up = []

                def lookup(tag):
                    looked_up.append(tag)
                    return {'tag_name': tag, 'prerelease': False, 'draft': False, 'target_commitish': 'main'}

                releases = add_unlisted_published([*self.releases, *listed], tags, lookup)
                self.assertEqual(looked_up, ['desktop-v0.2.0'])
                self.assertEqual(releases[-1]['target_commitish'], published)
                self.assertEqual(select_version(with_reservations(releases, tags), '0.1.0'),
                                 ('0.2.1', True, 'desktop-v0.2.0', ''))

    def test_unpublished_reservation_stays_an_orphan_after_the_lookup(self):
        self.assertEqual(add_unlisted_published(self.releases, ['desktop-v0.1.0', 'desktop-v0.2.0', 'other'],
                                                lambda tag: None), self.releases)

    def test_published_lookup_accepts_only_an_explicit_404_as_unpublished(self):
        def reply(code, text):
            return subprocess.CompletedProcess([], code, stdout=text)

        with patch('desktop_release_version.subprocess.run') as run:
            run.return_value = reply(0, 'HTTP/2.0 200 OK\r\nETag: x\r\n\r\n{"tag_name": "desktop-v0.2.0"}')
            self.assertEqual(published_release('example/dist', 'desktop-v0.2.0'), {'tag_name': 'desktop-v0.2.0'})
            run.return_value = reply(1, 'HTTP/2.0 404 Not Found\r\n\r\n{}')
            self.assertIsNone(published_release('example/dist', 'desktop-v0.2.0'))
            for text in ('HTTP/2.0 403 Forbidden\r\n\r\n{}', 'HTTP/2.0 502 Bad Gateway\r\n\r\n', ''):
                run.return_value = reply(1, text)
                with self.subTest(text=text), self.assertRaises(RuntimeError):
                    published_release('example/dist', 'desktop-v0.2.0')

    def test_orphaned_distribution_draft_is_reclaimed_at_head(self):
        self.commit('fix(desktop): drafted build')
        orphan = self.git('rev-parse', 'HEAD')
        self.releases.append({'tag_name': 'desktop-v0.1.1', 'prerelease': False,
                              'draft': True, 'target_commitish': orphan})
        self.commit('fix(desktop): next commit')
        self.assertEqual(select_version(self.releases, '0.1.0'), ('0.1.1', True, 'desktop-v0.1.0', orphan))

    def test_orphan_below_the_selected_version_is_left_in_place(self):
        self.commit('fix(desktop): reserved build')
        self.git('tag', 'desktop-v0.1.1')
        releases = with_reservations(self.releases, ['desktop-v0.1.0', 'desktop-v0.1.1'])
        self.commit('feat(desktop): next feature')
        self.assertEqual(select_version(releases, '0.1.0'), ('0.2.0', True, 'desktop-v0.1.0', ''))

    def test_preview_never_reclaims_an_orphan(self):
        self.commit('fix(desktop): reserved build')
        self.git('tag', 'desktop-v0.1.1')
        releases = with_reservations(self.releases, ['desktop-v0.1.0', 'desktop-v0.1.1'])
        self.commit('fix(desktop): next commit')
        self.assertEqual(select_version(releases, '0.1.0', '12', 'fix(desktop): next commit', '42')[::3],
                         ('0.1.2-pr.12.42', ''))

    def test_reservation_off_the_head_history_fails_closed(self):
        main = self.git('branch', '--show-current')
        self.git('checkout', '-qb', 'side')
        self.commit('fix(desktop): side build')
        self.git('tag', 'desktop-v0.1.1')
        self.git('checkout', '-q', main)
        self.commit('fix(desktop): main build')
        releases = with_reservations(self.releases, ['desktop-v0.1.0', 'desktop-v0.1.1'])
        with self.assertRaises(subprocess.CalledProcessError):
            select_version(releases, '0.1.0')

    def test_known_prerelease_tag_does_not_become_stable_reservation(self):
        self.git('tag', 'desktop-v9.0.0')
        self.releases.append({'tag_name': 'desktop-v9.0.0', 'prerelease': True})
        releases = with_reservations(self.releases, ['desktop-v0.1.0', 'desktop-v9.0.0'])
        self.commit('fix(desktop): next commit')
        self.assertEqual(select_version(releases, '0.1.0')[:2], ('0.1.1', True))

    def test_deleted_historical_releases_preserve_beta_baseline(self):
        self.commit('feat(desktop): historical release')
        self.git('tag', 'desktop-v0.4.0')
        self.commit('feat(desktop): next historical release')
        self.git('tag', 'desktop-v0.5.0')
        tags = ['desktop-v0.4.0', 'desktop-v0.5.0']
        releases = with_reservations(self.releases, tags)
        self.assertEqual(select_version(releases, '0.1.0')[:2], ('0.5.0', False))
        self.commit('feat(desktop): recovery feature')
        self.git('tag', 'desktop-v1.0.0')
        releases = with_reservations(releases, tags + ['desktop-v1.0.0'])
        self.assertEqual(select_version(releases, '0.1.0')[:2], ('0.6.0', True))
        self.git('tag', 'desktop-v0.6.0')
        orphan = self.git('rev-parse', 'HEAD')
        releases = with_reservations(releases, ['desktop-v0.6.0'])
        self.commit('fix(desktop): later change')
        self.assertEqual(select_version(releases, '0.1.0'), ('0.6.0', True, 'desktop-v0.5.0', orphan))

    def test_real_destination_draft_still_blocks_at_withdrawn_version(self):
        self.git('tag', 'desktop-v0.5.0')
        releases = with_reservations(self.releases, ['desktop-v0.5.0'])
        releases.append({'tag_name': 'desktop-v0.5.0', 'prerelease': False,
                         'draft': True, 'target_commitish': self.git('rev-parse', 'HEAD')})
        self.commit('feat(desktop): next feature')
        with self.assertRaises(ValueError):
            select_version(releases, '0.1.0')

    def test_withdrawn_release_version_is_not_reused(self):
        self.commit('fix(desktop): broken build')
        self.git('tag', 'desktop-v0.1.1')
        # The rollback procedure marks a broken stable release as a prerelease.
        self.releases.append({'tag_name': 'desktop-v0.1.1', 'prerelease': True})
        releases = with_reservations(self.releases, ['desktop-v0.1.0', 'desktop-v0.1.1'])
        self.commit('fix(desktop): repair broken build')
        self.assertEqual(select_version(releases, '0.1.0')[:2], ('0.1.2', True))

    def test_dependency_update_is_patch(self):
        self.commit('chore(deps): update dependencies', 'pnpm-lock.yaml')
        self.assertEqual(select_version(self.releases, '0.1.0')[:2], ('0.1.1', True))

    def test_feature_wins_over_fix(self):
        self.commit('feat(desktop): add feature')
        self.commit('fix(desktop): correct feature')
        self.assertEqual(select_version(self.releases, '0.1.0')[0], '0.2.0')

    def test_explicit_breaking_change_is_minor_during_beta(self):
        self.commit('feat(desktop)!: change contract')
        self.assertEqual(select_version(self.releases, '0.1.0')[0], '0.2.0')

    def test_accidental_major_is_excluded_but_tag_preserved(self):
        self.git('tag', 'desktop-v0.5.0')
        self.releases.append({'tag_name': 'desktop-v0.5.0', 'prerelease': False})
        self.commit('feat(desktop)!: beta change')
        self.git('tag', 'desktop-v1.0.0')
        self.releases.append({'tag_name': 'desktop-v1.0.0', 'prerelease': False})
        releases = with_reservations(self.releases, ['desktop-v1.0.0'])
        self.assertEqual(select_version(releases, '0.1.0')[:2], ('0.6.0', True))
        self.assertIn('desktop-v1.0.0', self.git('tag', '--list'))
        self.releases[-1] = {'tag_name': 'desktop-v1.0.0', 'prerelease': False,
                             'draft': True, 'target_commitish': self.git('rev-parse', 'HEAD')}
        self.assertEqual(select_version(self.releases, '0.1.0')[0], '0.6.0')

    def test_other_stable_majors_and_major_baseline_fail_closed(self):
        with self.assertRaises(ValueError):
            select_version([], '1.0.0')
        self.releases.append({'tag_name': 'desktop-v2.0.0', 'prerelease': False})
        with self.assertRaises(ValueError):
            select_version(self.releases, '0.1.0')

    def test_orphaned_major_draft_still_requires_beta_policy_change(self):
        self.commit('fix(desktop): reserved build')
        orphan = self.git('rev-parse', 'HEAD')
        self.commit('fix(desktop): next commit')
        for version in ('1.0.1', '2.0.0', '9.0.0'):
            with self.subTest(version=version):
                releases = self.releases + [{'tag_name': 'desktop-v' + version,
                    'prerelease': False, 'draft': True, 'target_commitish': orphan}]
                with self.assertRaisesRegex(ValueError, 'explicit beta policy change'):
                    select_version(releases, '0.1.0')

    def test_accidental_major_orphan_remains_excluded(self):
        orphan = self.git('rev-parse', 'HEAD')
        self.commit('fix(desktop): next commit')
        releases = self.releases + [{'tag_name': 'desktop-v1.0.0',
            'prerelease': False, 'draft': True, 'target_commitish': orphan}]
        self.assertEqual(select_version(releases, '0.1.0'),
                         ('0.1.1', True, 'desktop-v0.1.0', ''))

    def test_unrelated_breaking_change_is_ignored(self):
        self.commit('feat(web)!: change web contract', 'apps/client/app.ts')
        self.commit('fix(desktop): fix app')
        self.assertEqual(select_version(self.releases, '0.1.0')[0], '0.1.1')

    def test_docs_only_does_not_release(self):
        self.commit('docs(desktop): explain app', 'apps/desktop/README.md')
        self.assertEqual(select_version(self.releases, '0.1.0')[:2], ('0.1.0', False))

    def test_preview_uses_pr_title_and_is_not_stable(self):
        self.commit('Merge branch into test merge')
        result = select_version(self.releases, '0.1.0', '12', 'feat(desktop): add feature', '42')
        self.assertEqual(result[:2], ('0.2.0-pr.12.42', True))

    def test_prereleases_and_other_tags_are_not_baselines(self):
        self.releases += [{'tag_name': 'v2026.10.15', 'prerelease': False},
                          {'tag_name': 'desktop-v9.0.0', 'prerelease': True}]
        self.commit('fix(desktop): fix app')
        self.assertEqual(select_version(self.releases, '0.1.0')[0], '0.1.1')

    def test_latest_version_is_semantic_not_lexicographic(self):
        self.commit('fix(desktop): fix app')
        self.git('tag', 'desktop-v0.10.0')
        self.releases.append({'tag_name': 'desktop-v0.10.0', 'prerelease': False})
        self.commit('fix(desktop): another fix')
        self.assertEqual(select_version(self.releases, '0.1.0')[0], '0.10.1')

    def test_stale_checkout_fails_closed(self):
        original = self.git('rev-parse', 'HEAD')
        self.commit('fix(desktop): fix app')
        self.git('tag', 'desktop-v0.1.1')
        self.releases.append({'tag_name': 'desktop-v0.1.1', 'prerelease': False})
        self.git('checkout', '-q', original)
        with self.assertRaises(subprocess.CalledProcessError):
            select_version(self.releases, '0.1.0')

    def test_merge_uses_first_parent_diff(self):
        main = self.git('branch', '--show-current')
        self.git('checkout', '-qb', 'feature')
        self.commit('fix(desktop): feature implementation')
        self.git('checkout', '-q', main)
        self.git('merge', '--no-ff', '-qm', 'feat(desktop): merged feature', 'feature')
        self.assertEqual(select_version(self.releases, '0.1.0')[0], '0.2.0')

    def test_commit_rules(self):
        for message, level in [('fix: repair', 1), ('perf: faster', 1),
                               ('build: rebuild', 1), ('ci: adjust workflow', 0),
                               ('feat: feature', 2), ('feat!: breaking', 3),
                               ('fix: change\n\nBREAKING CHANGE: new format', 3),
                               ('fix: change\n\nBREAKING-CHANGE: new format', 3)]:
            with self.subTest(message=message):
                self.assertEqual(bump_level(message), level)

    def test_release_notes_are_scoped_and_explain_bump(self):
        self.commit('feat(web): unrelated', 'apps/client/page.tsx')
        self.commit('feat(desktop): add feature')
        notes = release_notes('0.2.0', 'desktop-v0.1.0', 'example/repo', 'example/dist')
        self.assertIn('Version selection: minor', notes)
        self.assertIn('https://github.com/example/dist/releases/latest/download/install.sh', notes)
        self.assertIn('setup.exe for Windows (one installer for x64 and ARM64)', notes)
        self.assertIn("## What's new", notes)
        self.assertIn('### New\n\n- Add feature.', notes)
        self.assertIn('<summary>Commits</summary>', notes)
        self.assertIn('- feat(desktop): add feature ([', notes)
        self.assertNotIn('feat(web): unrelated', notes)
        self.assertIn('https://github.com/example/repo/commit/', notes)
        sha = self.git('rev-parse', 'HEAD')
        self.assertIn(f'([`{sha[:7]}`](https://github.com/example/repo/commit/{sha}))', notes)
        self.assertNotIn('[commit]', notes)

    def test_notes_exclude_server_code_and_release_bookkeeping(self):
        self.commit('fix(retrieval): server-only change', 'b4m-core/services/src/llm/retrieval.ts')
        self.commit('fix(api): backend-only change', 'apps/client/pages/api/chat.ts')
        Path('apps/desktop/package.json').write_text('{"name":"@bike4mind/desktop","version":"0.1.1"}')
        self.git('add', '.')
        self.git('commit', '-qm', 'chore(release): version packages')
        self.commit('test(desktop): expand coverage', 'apps/desktop/src/app.test.ts')
        self.commit('fix(desktop): repair window')
        notes = release_notes('0.1.1', 'desktop-v0.1.0', 'example/repo', 'example/dist')
        self.assertIn('- Repair window.', notes)
        self.assertIn('- fix(desktop): repair window (', notes)
        for subject in ('fix(retrieval)', 'fix(api)', 'chore(release)', 'test(desktop)'):
            self.assertNotIn(subject, notes)

    def test_notes_keep_shared_desktop_modules_not_whole_packages(self):
        sources = {
            'apps/desktop/src/imports.ts': """import '@unused';
import { parse } from '@bike4mind/cli/skills';
import { scan } from '@bike4mind/utils/artifactParser';
import { model } from '@bike4mind/common';
import { client } from '@bike4mind/mcp';""",
            'b4m-core/utils/package.json': '{"name":"@bike4mind/utils"}',
            'packages/cli/package.json': '{"name":"@bike4mind/cli"}',
            'b4m-core/common/package.json': '{"name":"@bike4mind/common"}',
            'b4m-core/mcp/package.json': '{"name":"@bike4mind/mcp"}',
            'b4m-core/utils/src/artifactParser.ts': "export { scan } from './scanner';",
            'b4m-core/utils/src/scanner.ts': 'export const scan = 1;',
            'packages/cli/src/skills/index.ts': "export { parse } from '../utils/commandParser.js';",
            'packages/cli/src/utils/commandParser.ts': 'export const parse = 1;',
        }
        for path, source in sources.items():
            file = Path(path)
            file.parent.mkdir(parents=True, exist_ok=True)
            file.write_text(source)
        self.commit('chore: shared baseline')
        self.git('tag', 'desktop-v0.1.1')
        for subject, path in (
            ('fix(utils): artifact scan', 'b4m-core/utils/src/scanner.ts'),
            ('fix(cli): skill parsing', 'packages/cli/src/utils/commandParser.ts'),
            ('fix(cli): unrelated command', 'packages/cli/src/core/agent.ts'),
            ('fix(utils): server extraction', 'b4m-core/utils/src/server.ts'),
            ('fix(common): shared model', 'b4m-core/common/src/models.ts'),
            ('fix(mcp): shared transport', 'b4m-core/mcp/src/client.ts'),
        ):
            self.commit(subject, path)
        shared = shared_note_inputs('HEAD') | shared_note_inputs('desktop-v0.1.1')
        for sha in self.git('rev-list', 'desktop-v0.1.1..HEAD').splitlines():
            subject = self.git('show', '-s', '--format=%s', sha)
            self.assertEqual(note_relevant(sha, shared), 'unrelated' not in subject and 'server extraction' not in subject)

    def test_notes_follow_second_hop_packages_but_not_type_only_imports(self):
        sources = {
            'apps/desktop/src/imports.ts': "import { scan } from '@bike4mind/utils/artifactParser';\nimport './setup';",
            'apps/desktop/src/setup.ts': 'export const setup = 1;',
            'b4m-core/utils/package.json': '{"name":"@bike4mind/utils"}',
            'b4m-core/observability/package.json': '{"name":"@bike4mind/observability"}',
            'b4m-core/agents/package.json': '{"name":"@bike4mind/agents"}',
            'b4m-core/utils/src/artifactParser.ts': "import { Logger } from '@bike4mind/observability';\nimport type { Agent } from '@bike4mind/agents';",
            'b4m-core/observability/src/index.ts': 'export const Logger = 1;',
            'b4m-core/agents/src/index.ts': 'export const Agent = 1;',
        }
        for path, source in sources.items():
            file = Path(path)
            file.parent.mkdir(parents=True, exist_ok=True)
            file.write_text(source)
        self.commit('chore: shared baseline')
        shared = shared_note_inputs('HEAD')
        self.assertIn('b4m-core/observability/src/index.ts', shared)
        self.assertNotIn('b4m-core/agents/src/index.ts', shared)

    def test_desktop_manifest_only_commit_is_visible(self):
        Path('apps/desktop').mkdir(parents=True, exist_ok=True)
        Path('apps/desktop/package.json').write_text('{"name":"@bike4mind/desktop","dependencies":{"x":"1"}}')
        self.git('add', '.')
        self.git('commit', '-qm', 'fix(deps): bump runtime dependency')
        self.assertTrue(note_relevant(self.git('rev-parse', 'HEAD'), set()))

    def shared_baseline(self):
        sources = {
            'apps/desktop/package.json': json.dumps({'name': '@bike4mind/desktop',
                'dependencies': {'@bike4mind/utils': 'workspace:*'}}),
            'pnpm-lock.yaml': json.dumps({'lockfileVersion': '9.0',
                'importers': {'.': {}, 'apps/desktop': {}, 'b4m-core/utils': {}},
                'snapshots': {}, 'packages': {}}),
            'apps/desktop/src/imports.ts': "import { scan } from '@bike4mind/utils/scanner';",
            'b4m-core/utils/package.json': '{"name":"@bike4mind/utils"}',
            'b4m-core/utils/src/scanner.ts': "export { value } from './value.js';",
            'b4m-core/utils/src/value.ts': "export const value = 'caf\u00e9';",
        }
        for path, source in sources.items():
            file = Path(path)
            file.parent.mkdir(parents=True, exist_ok=True)
            file.write_text(source)
        self.commit('chore: shared baseline')
        self.git('tag', 'desktop-v0.1.1')

    def shared_release(self):
        self.shared_baseline()
        self.releases.append({'tag_name': 'desktop-v0.1.1', 'prerelease': False})

    def test_shared_only_change_waits_for_a_desktop_release(self):
        self.shared_release()
        self.commit('feat(utils): server-side option', 'b4m-core/utils/src/value.ts')
        self.assertEqual(select_version(self.releases, '0.1.0', require_desktop_change=True),
                         ('0.1.1', False, 'desktop-v0.1.1', ''))

    def test_manual_run_publishes_shared_only_change_as_patch(self):
        self.shared_release()
        self.commit('feat(utils): server-side option', 'b4m-core/utils/src/value.ts')
        self.assertEqual(select_version(self.releases, '0.1.0')[:2], ('0.1.2', True))

    def test_desktop_change_ships_waiting_shared_change_without_minor_bump(self):
        self.shared_release()
        self.commit('feat(utils): server-side option', 'b4m-core/utils/src/value.ts')
        self.commit('fix(desktop): repair window')
        self.assertEqual(select_version(self.releases, '0.1.0', require_desktop_change=True)[:2], ('0.1.2', True))

    def test_other_scope_touching_the_app_releases_as_minor(self):
        self.shared_release()
        self.commit('feat(artifacts): visual refresh', 'apps/desktop/src/artifacts.tsx')
        self.assertEqual(select_version(self.releases, '0.1.0', require_desktop_change=True)[:2], ('0.2.0', True))

    def test_preview_builds_are_not_held_back(self):
        self.shared_release()
        self.commit('feat(utils): server-side option', 'b4m-core/utils/src/value.ts')
        version, publish, _, _ = select_version(self.releases, '0.1.0', '12', 'feat(utils): server-side option',
                                                '42', require_desktop_change=True)
        self.assertEqual((version, publish), ('0.1.2-pr.12.42', True))

    def test_desktop_change_covers_scope_app_files_and_client_packages(self):
        cases = [('fix(desktop): docs only', 'README.md', True),
                 ('feat(artifacts): refresh', 'apps/desktop/src/view.tsx', True),
                 ('feat(tokens): new palette', 'packages/design-tokens/src/colors.ts', True),
                 ('fix(auth): refresh token', 'b4m-core/client-auth/src/session.ts', True),
                 ('fix(local-models): detect GPU', 'b4m-core/local-models/src/detect.ts', True),
                 ('chore(catalog): add a model', 'catalog/model-hub/models.json', True),
                 ('feat(common): model hub field', 'b4m-core/common/src/schemas/modelHub.ts', True),
                 ('feat(common): server schema', 'b4m-core/common/src/schemas/lake.ts', False),
                 ('feat(utils): server option', 'b4m-core/utils/src/value.ts', False),
                 ('test(artifacts): cover view', 'apps/desktop/src/view.test.tsx', False),
                 ('docs: reword comments', 'apps/desktop/src/host.ts', False),
                 ('chore(release): version packages', 'apps/desktop/package.json', False)]
        for subject, path, expected in cases:
            with self.subTest(subject=subject):
                self.commit(subject, path)
                self.assertEqual(desktop_change(self.git('rev-parse', 'HEAD'), subject), expected)

    def test_notes_scan_only_release_endpoints_for_long_backlog(self):
        self.shared_baseline()
        for number in range(40):
            self.commit(f'fix(utils): scan {number}', 'b4m-core/utils/src/value.ts')
        with patch('desktop_release_version.shared_note_inputs', wraps=shared_note_inputs) as scan:
            notes = release_notes('0.1.2', 'desktop-v0.1.1', 'example/repo', 'example/dist')
        self.assertEqual([call.args for call in scan.call_args_list],
                         [('HEAD',), ('desktop-v0.1.1',)])
        self.assertEqual(notes.count('- fix(utils): scan '), 40)

    def test_shared_sources_use_one_batch_process(self):
        self.shared_baseline()
        with patch('desktop_release_version.subprocess.Popen', wraps=subprocess.Popen) as spawn:
            shared = shared_note_inputs('HEAD')
        commands = [call.args[0] for call in spawn.call_args_list]
        self.assertEqual(commands, [['git', 'ls-tree', '-r', '--full-tree', '--name-only', 'HEAD'],
                                    ['git', 'cat-file', '--batch']])
        self.assertEqual(shared, {'b4m-core/utils/src/scanner.ts',
                                  'b4m-core/utils/src/value.ts'})

    def test_notes_keep_deleted_shared_sources_from_previous_release(self):
        self.shared_baseline()
        self.git('rm', 'b4m-core/utils/src/scanner.ts', 'b4m-core/utils/src/value.ts')
        self.git('commit', '-qm', 'fix(utils): remove old scanner')
        self.git('rm', 'apps/desktop/src/imports.ts')
        self.git('commit', '-qm', 'refactor(desktop): drop scanner import')
        notes = release_notes('0.1.2', 'desktop-v0.1.1', 'example/repo', 'example/dist')
        self.assertIn('fix(utils): remove old scanner', notes)
        self.assertEqual(shared_note_inputs('HEAD'), set())

    def test_notes_keep_new_shared_sources_from_head(self):
        self.shared_baseline()
        self.commit('fix(utils): update scanner', 'b4m-core/utils/src/value.ts')
        notes = release_notes('0.1.1', 'desktop-v0.1.0', 'example/repo', 'example/dist')
        self.assertIn('fix(utils): update scanner', notes)

    def test_cross_cutting_feature_touching_desktop_is_whats_new(self):
        self.commit('feat(artifacts): visual refresh for web and Desktop', 'apps/desktop/src/artifacts.tsx')
        notes = release_notes('0.2.0', 'desktop-v0.1.0', 'example/repo', 'example/dist')
        whats_new = notes.split('<details>')[0]
        self.assertIn('- Visual refresh for web and Desktop.', whats_new)
        self.assertNotIn('Behind-the-scenes updates; nothing new to try in this version.', notes)

    def test_shared_only_feature_is_listed_but_not_announced(self):
        self.shared_baseline()
        self.commit('feat(utils): shared scanner option', 'b4m-core/utils/src/value.ts')
        notes = release_notes('0.2.0', 'desktop-v0.1.0', 'example/repo', 'example/dist')
        self.assertIn('feat(utils): shared scanner option', notes.split('<details>')[1])
        self.assertIn('Behind-the-scenes updates; nothing new to try in this version.', notes.split('<details>')[0])

    def test_in_app_history_announces_only_changes_to_the_app(self):
        self.shared_baseline()
        self.commit('feat(utils): shared option one', 'b4m-core/utils/src/value.ts')
        self.commit('feat(artifacts): refresh one', 'apps/desktop/src/artifacts.tsx')
        self.git('tag', 'desktop-v0.2.0')
        self.commit('feat(utils): shared option two', 'b4m-core/utils/src/value.ts')
        self.commit('feat(artifacts): refresh two', 'apps/desktop/src/artifacts.tsx')
        releases = [{'tag_name': tag, 'prerelease': False,
                     'target_commitish': self.git('rev-parse', f'{tag}^{{commit}}')}
                    for tag in ('desktop-v0.1.1', 'desktop-v0.2.0')]
        history = current_history('0.3.0', 'desktop-v0.2.0', releases)
        texts = {entry['version']: [item['text'] for item in entry['entries']] for entry in history}
        self.assertEqual(texts['0.3.0'], ['Refresh two.'])
        self.assertEqual(texts['0.2.0'], ['Refresh one.'])

    def test_notes_without_previous_release_scan_head_once(self):
        self.shared_baseline()
        with patch('desktop_release_version.shared_note_inputs', wraps=shared_note_inputs) as scan:
            notes = release_notes('0.1.0', '', 'example/repo', 'example/dist')
        self.assertEqual([call.args for call in scan.call_args_list], [('HEAD',)])
        self.assertIn('initial package baseline', notes)

    def test_build_only_shared_feature_is_patch_with_accurate_placeholder(self):
        self.shared_baseline()
        self.commit('feat(utils): server-only feature', 'b4m-core/utils/src/server.ts')
        self.assertEqual(select_version(self.releases, '0.1.0')[0], '0.1.1')
        notes = release_notes('0.1.2', 'desktop-v0.1.1', 'example/repo', 'example/dist')
        self.assertIn('Version selection: patch.', notes)
        self.assertIn('Behind-the-scenes updates; nothing new to try in this version.', notes)
        self.assertNotIn('<details>', notes)
        self.assertNotIn('server-only feature', notes)

    def test_notes_explain_empty_build_only_release(self):
        self.commit('test(desktop): expand coverage', 'apps/desktop/src/app.test.ts')
        notes = release_notes('0.1.1', 'desktop-v0.1.0', 'example/repo', 'example/dist')
        self.assertIn('Behind-the-scenes updates; nothing new to try in this version.', notes)
        self.assertNotIn('<details>', notes)
        self.assertNotIn('test(desktop): expand coverage', notes)


if __name__ == '__main__':
    unittest.main()
