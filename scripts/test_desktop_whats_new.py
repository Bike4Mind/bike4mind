import json
import unittest

from desktop_release_version import release_history
from desktop_whats_new import history_json, notes_markdown, parse_subject, user_entry, version_notes


class ParseSubjectTest(unittest.TestCase):
    def test_parses_all_parts(self):
        self.assertEqual(parse_subject('feat(desktop)!: add thing (#123)'),
                         {'type': 'feat', 'scope': 'desktop', 'breaking': True, 'text': 'add thing', 'pr': 123})

    def test_scope_and_pr_are_optional(self):
        self.assertEqual(parse_subject('fix: repair'),
                         {'type': 'fix', 'scope': None, 'breaking': False, 'text': 'repair', 'pr': None})

    def test_non_conventional_is_none(self):
        self.assertIsNone(parse_subject('Merge branch main'))
        self.assertIsNone(parse_subject('feat(desktop):nospace'))


class UserEntryTest(unittest.TestCase):
    def test_category_mapping(self):
        self.assertEqual(user_entry('feat(desktop): add dark mode')['category'], 'new')
        self.assertEqual(user_entry('perf(desktop): load faster')['category'], 'improved')
        self.assertEqual(user_entry('fix(desktop): repair window')['category'], 'fixed')

    def test_strips_prefix_and_pr_capitalises_and_ends_with_period(self):
        self.assertEqual(user_entry('feat(desktop): add dark mode (#42)'),
                         {'category': 'new', 'text': 'Add dark mode.'})
        self.assertEqual(user_entry('fix(desktop): Repair window.')['text'], 'Repair window.')

    def test_keeps_other_scopes_and_missing_scope(self):
        for subject, category in (('feat(artifacts): modern visual refresh (#10459)', 'new'),
                                  ('fix(web): thing', 'fixed'), ('feat: shared change', 'new')):
            with self.subTest(subject=subject):
                self.assertEqual(user_entry(subject)['category'], category)

    def test_drops_non_user_types(self):
        for kind in ('refactor', 'test', 'ci', 'chore', 'docs', 'style', 'build', 'revert'):
            with self.subTest(kind=kind):
                self.assertIsNone(user_entry(f'{kind}(desktop): something'))

    def test_drops_unparseable(self):
        self.assertIsNone(user_entry('random words'))

    def test_security_wording_is_neutral(self):
        for subject in ('fix(desktop): close path traversal in file read',
                        'feat(desktop): block sandbox escape',
                        'fix(desktop): Prevent token LEAK',
                        'fix(desktop): patch CVE-2026-1234'):
            with self.subTest(subject=subject):
                self.assertEqual(user_entry(subject),
                                 {'category': 'improved', 'text': 'Strengthened a safety check.'})

    def test_security_words_match_whole_words_only(self):
        self.assertEqual(user_entry('fix(desktop): escapement clock renders')['category'], 'fixed')
        self.assertEqual(user_entry('fix(desktop): tapestry view')['category'], 'fixed')

    def test_everyday_escape_and_secure_are_not_security(self):
        self.assertEqual(user_entry('fix(desktop): leave Enter and Escape to the IME while composing'),
                         {'category': 'fixed', 'text': 'Leave Enter and Escape to the IME while composing.'})
        self.assertEqual(user_entry('feat(desktop): add the end-to-end secure channel')['category'], 'new')

    def test_skip_label_drops(self):
        self.assertIsNone(user_entry('feat(desktop): add thing', labels=('release-note: skip',)))
        self.assertIsNotNone(user_entry('feat(desktop): add thing', labels=('other',)))


class VersionNotesTest(unittest.TestCase):
    def test_dedupes_and_orders(self):
        notes = version_notes('0.2.0', '2026-01-02', [
            'fix(desktop): repair window', 'feat(desktop): add thing', 'perf(desktop): go faster',
            'feat(desktop): add thing (#9)', 'chore(desktop): ignore'])
        self.assertEqual(notes['version'], '0.2.0')
        self.assertEqual(notes['date'], '2026-01-02')
        self.assertEqual([entry['category'] for entry in notes['entries']], ['new', 'improved', 'fixed'])
        self.assertEqual(len(notes['entries']), 3)


class HistoryJsonTest(unittest.TestCase):
    def test_shape(self):
        versions = [version_notes('0.2.0', '2026-01-02', ['feat(desktop): add thing'])]
        text = history_json(versions)
        self.assertTrue(text.endswith('}\n'))
        self.assertIn('\n  "versions": [', text)
        self.assertEqual(json.loads(text), {'versions': [{'version': '0.2.0', 'date': '2026-01-02',
                         'entries': [{'category': 'new', 'text': 'Add thing.'}]}]})
        text.encode('ascii')


class NotesMarkdownTest(unittest.TestCase):
    def test_groups_and_omits_empty(self):
        entries = [{'category': 'new', 'text': 'Add thing.'}, {'category': 'fixed', 'text': 'Repair window.'}]
        self.assertEqual(notes_markdown(entries),
                         '### New\n\n- Add thing.\n\n### Fixed\n\n- Repair window.')
        self.assertNotIn('Improved', notes_markdown(entries))

    def test_empty(self):
        self.assertEqual(notes_markdown([]), '')


class ReleaseHistoryTest(unittest.TestCase):
    releases = [{'tag_name': f'desktop-v0.{minor}.0', 'prerelease': False, 'draft': False,
                 'target_commitish': f'sha{minor}'} for minor in range(1, 8)]

    def run_history(self, subjects_between, releases=None):
        return release_history('0.8.0', '2026-03-01', ['feat(desktop): current'], releases or self.releases,
                               subjects_between, lambda sha: f'date-{sha}')

    def test_current_plus_four_newest_first(self):
        calls = []

        def between(previous, sha):
            calls.append((previous, sha))
            return [f'fix(desktop): change in {sha}']
        versions = self.run_history(between)
        self.assertEqual([v['version'] for v in versions], ['0.8.0', '0.7.0', '0.6.0', '0.5.0', '0.4.0'])
        self.assertEqual(calls[0], ('sha6', 'sha7'))
        self.assertEqual(versions[1]['date'], 'date-sha7')

    def test_skips_drafts_prereleases_and_current(self):
        releases = self.releases + [
            {'tag_name': 'desktop-v0.9.0', 'prerelease': False, 'draft': True, 'target_commitish': 'x'},
            {'tag_name': 'desktop-v0.8.0', 'prerelease': False, 'draft': False, 'target_commitish': 'y'},
            {'tag_name': 'desktop-v0.7.1', 'prerelease': True, 'draft': False, 'target_commitish': 'z'}]
        versions = self.run_history(lambda previous, sha: [], releases)
        self.assertEqual([v['version'] for v in versions][:2], ['0.8.0', '0.7.0'])

    def test_failure_skips_that_version_only(self):
        def between(previous, sha):
            if sha == 'sha6':
                raise RuntimeError('boom')
            return ['fix(desktop): ok']
        versions = self.run_history(between)
        self.assertEqual([v['version'] for v in versions], ['0.8.0', '0.7.0', '0.5.0', '0.4.0'])

    def test_oldest_release_has_no_previous(self):
        calls = []
        release_history('0.2.0', 'd', [], self.releases[:1], lambda p, s: calls.append((p, s)) or [], lambda s: 'd')
        self.assertEqual(calls, [(None, 'sha1')])


if __name__ == '__main__':
    unittest.main()
