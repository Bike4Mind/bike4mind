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

describe('one record per run', () => {
  it('keeps a run with fifty denials as a single entry, so it evicts no other command', () => {
    const record = new SandboxDenialRecord();
    record.record('chat-1', 'first', '/project', [denial]);
    const many = Array.from({ length: 200 }, (_, index) => ({ operation: 'file-write-create', target: `/o/${index}` }));
    record.record('chat-1', 'noisy', '/project', many);
    expect(record.wasDeniedRecently('chat-1', 'first', '/project')).toBe(true);
    expect(record.wasDeniedRecently('chat-1', 'noisy', '/project')).toBe(true);
  });

  it('keeps the last fifty runs of a chat', () => {
    const record = new SandboxDenialRecord();
    for (let index = 0; index < 51; index++) record.record('chat-1', `run ${index}`, '/project', [denial]);
    expect(record.wasDeniedRecently('chat-1', 'run 0', '/project')).toBe(false);
    expect(record.wasDeniedRecently('chat-1', 'run 1', '/project')).toBe(true);
    expect(record.wasDeniedRecently('chat-1', 'run 50', '/project')).toBe(true);
  });

  it("adds a late denial to the same command's run just recorded instead of a new one", () => {
    const record = new SandboxDenialRecord();
    for (let index = 0; index < 49; index++) record.record('chat-1', `other ${index}`, '/project', [denial]);
    record.record('chat-1', 'make', '/project', [denial]);
    for (let index = 0; index < 20; index++) record.recordLate('chat-1', 'make', '/project', denial);
    expect(record.wasDeniedRecently('chat-1', 'other 0', '/project')).toBe(true);
  });

  it('stops counting a denial at the thirty minute mark, at the check', () => {
    let clock = 1000;
    const record = new SandboxDenialRecord(() => clock);
    record.record('chat-1', 'make', '/project', [denial]);
    clock += RECENT_DENIAL_MS;
    expect(record.wasDeniedRecently('chat-1', 'make', '/project')).toBe(true);
    clock += 1;
    expect(record.wasDeniedRecently('chat-1', 'make', '/project')).toBe(false);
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
