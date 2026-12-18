"""Plain-language "What's new" notes for B4M Desktop, derived from Conventional Commit subjects.

Pure functions only: callers pass subjects in, so everything here is unit-testable without git.
The JSON schema is defined by apps/desktop/src/shared/whatsNew.ts; keep the two in sync.
"""

import json
import re

CATEGORIES = ('new', 'improved', 'fixed')
HEADINGS = {'new': 'New', 'improved': 'Improved', 'fixed': 'Fixed'}
TYPE_CATEGORY = {'feat': 'new', 'perf': 'improved', 'fix': 'fixed'}
SKIP_LABEL = 'release-note: skip'
# Must match NO_USER_FACING_CHANGES in apps/desktop/src/shared/whatsNewNotes.ts.
NO_USER_FACING_CHANGES = 'Behind-the-scenes updates; nothing new to try in this version.'
SECURITY_TEXT = 'Strengthened a safety check.'
# A security fix must never describe the weakness it closed, so any such subject gets neutral wording.
SECURITY_WORDS = re.compile(
    r'\b(?:security|vulnerabilit\w*|vuln\w*|cves?(?:-\d+-\d+)?|exploit\w*|injection|bypass\w*|'
    r'leak\w*|traversal|xss|csrf|ssrf|rce|sandbox escape|privilege|malicious|attack\w*)\b',
    re.I)
SUBJECT = re.compile(r'^(?P<type>[a-z]+)(?:\((?P<scope>[^()\n]*)\))?(?P<breaking>!)?: (?P<text>.+?)'
                     r'(?: \(#(?P<pr>\d+)\))?$')


def parse_subject(subject):
    """Split `type(scope)!: text (#123)` into its parts; None when the subject is not conventional."""
    match = SUBJECT.match(subject.strip())
    if not match:
        return None
    return {'type': match['type'], 'scope': match['scope'], 'breaking': bool(match['breaking']),
            'text': match['text'].strip(), 'pr': int(match['pr']) if match['pr'] else None}


def sentence(text):
    text = text.strip()
    text = text[:1].upper() + text[1:]
    return text if text.endswith(('.', '!', '?')) else text + '.'


def user_entry(subject, labels=()):
    """Return {category, text} for a user-visible change, else None.

    Any scope counts: callers pass only Desktop-scoped commits or ones that change the app itself
    (note_subjects in desktop_release_version.py), so a cross-cutting feat(artifacts) is listed.
    """
    if SKIP_LABEL in labels:
        return None
    parsed = parse_subject(subject)
    if not parsed or parsed['type'] not in TYPE_CATEGORY:
        return None
    if SECURITY_WORDS.search(parsed['text']):
        return {'category': 'improved', 'text': SECURITY_TEXT}
    return {'category': TYPE_CATEGORY[parsed['type']], 'text': sentence(parsed['text'])}


def version_notes(version, date, subjects):
    """Build one version's entries: deduplicated, ordered new, improved, fixed (stable within each)."""
    entries = []
    for subject in subjects:
        entry = user_entry(subject)
        if entry and entry not in entries:
            entries.append(entry)
    entries.sort(key=lambda entry: CATEGORIES.index(entry['category']))
    return {'version': version, 'date': date, 'entries': entries}


def history_json(versions):
    """Serialise versions (newest first) into the bundled whats-new.json text."""
    return json.dumps({'versions': versions}, indent=2, ensure_ascii=True) + '\n'


def notes_markdown(entries):
    """Markdown groups for the GitHub release body; empty categories are omitted."""
    blocks = []
    for category in CATEGORIES:
        texts = [entry['text'] for entry in entries if entry['category'] == category]
        if texts:
            blocks.append(f'### {HEADINGS[category]}\n\n' + '\n'.join(f'- {text}' for text in texts))
    return '\n\n'.join(blocks)
