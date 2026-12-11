import { describe, expect, it } from 'vitest';
import { normalizeCommand, RECENT_DENIAL_MS, SandboxDenialRecord } from './sandboxDenialRecord';

const denial = { operation: 'file-write-create', target: '/outside/x' };

describe('SandboxDenialRecord', () => {
  it('answers for the same command and folder in the same chat only, while the denial is recent', () => {
    let clock = 0;
    const record = new SandboxDenialRecord(() => clock);
    record.record('chat-1', 'touch /outside/x', '/project', [denial]);

    expect(record.wasDeniedRecently('chat-1', 'touch /outside/x', '/project')).toBe(true);
    expect(record.wasDeniedRecently('chat-2', 'touch /outside/x', '/project')).toBe(false);
    expect(record.wasDeniedRecently('chat-1', 'touch /outside/y', '/project')).toBe(false);
    expect(record.wasDeniedRecently('chat-1', 'touch /outside/x', '/other')).toBe(false);

    clock = RECENT_DENIAL_MS + 1;
    expect(record.wasDeniedRecently('chat-1', 'touch /outside/x', '/project')).toBe(false);
  });

  it('owes one note per late denial, given once, naming the earlier command', () => {
    const record = new SandboxDenialRecord();
    record.recordLate('chat-1', 'make install', '/project', denial);

    expect(record.wasDeniedRecently('chat-1', 'make install', '/project')).toBe(true);
    const notes = record.takeLateNotes('chat-1');
    expect(notes).toContain('`make install`');
    expect(notes).toContain('file-write-create /outside/x');
    expect(record.takeLateNotes('chat-1')).toBeNull();
    expect(record.takeLateNotes('chat-2')).toBeNull();
  });

  it('keeps the note to one short line for a long multi-line command', () => {
    const record = new SandboxDenialRecord();
    const command = `cat <<'EOF' > run.sh\n${'echo step\n'.repeat(500)}EOF\nbash run.sh &`;
    record.recordLate('chat-1', command, '/project', denial);

    const notes = record.takeLateNotes('chat-1') ?? '';
    expect(notes.split('\n')).toHaveLength(1);
    expect(notes.length).toBeLessThan(300);
    expect(record.wasDeniedRecently('chat-1', command, '/project')).toBe(true);
  });

  it('records nothing for a run without denials', () => {
    const record = new SandboxDenialRecord();
    record.record('chat-1', 'false', '/project', []);
    expect(record.wasDeniedRecently('chat-1', 'false', '/project')).toBe(false);
  });
});

describe('normalizeCommand', () => {
  it('unifies line endings and drops trailing blanks, and nothing inside a line', () => {
    expect(normalizeCommand('  pnpm test  \r\n  --run \n')).toBe('pnpm test\n  --run');
    expect(normalizeCommand('echo "a  b"')).toBe('echo "a  b"');
  });

  it('makes a run match its retry that differs only by trailing blanks or CRLF', () => {
    const record = new SandboxDenialRecord();
    record.record('chat-1', 'make test \n', '/project', [denial]);
    expect(record.wasDeniedRecently('chat-1', 'make test', '/project')).toBe(true);
    expect(record.wasDeniedRecently('chat-1', 'make  test', '/project')).toBe(false);
  });
});
