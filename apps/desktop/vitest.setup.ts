import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll } from 'vitest';
import { RUN_ROOT_ENV, redirectHomedir, redirectTmpdir, removeRoot, sandboxedHome } from './vitest.tempRoot';

// The app reads ~/.claude/CLAUDE.md into every session's prompt, so each file gets its own HOME.
// Parent is the run root, not tmpdir(): under --no-isolate tmpdir() is the previous file's deleted root.
const root = mkdtempSync(join(process.env[RUN_ROOT_ENV] ?? tmpdir(), 'b4m-desktop-test-'));
const home = join(root, 'home');
mkdirSync(home);
redirectTmpdir(root);
redirectHomedir(home);
// Throws before any test runs when the redirect did not take.
sandboxedHome();

// No test reaches this machine's session bus: on a Linux desktop the host's default key store
// would otherwise create items in the user's real keyring. Tests that need a bus pass their own.
process.env.DBUS_SESSION_BUS_ADDRESS = 'disabled:';

afterAll(() => removeRoot(root));
