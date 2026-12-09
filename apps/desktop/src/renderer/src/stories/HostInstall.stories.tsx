import type { Story, StoryDefault } from './ladleTypes';
import Sheet from '@mui/joy/Sheet';
import Stack from '@mui/joy/Stack';
import Typography from '@mui/joy/Typography';
import type { HostInstallFailure, HostInstallProgress } from '@shared/hostConnection';
import type { SshHostRoute } from '@shared/sshTarget';
import { HostErrorDetail, HostOperationNotice } from '../chat/HostStatus';

/*
 * A remote host's install card while Desktop puts the pinned Node runtime on the machine
 * (main/host/remote/install), and the failures that step can end in. The texts are what main sends.
 */

const route: SshHostRoute = { source: 'manual', target: { host: 'devbox.example', user: 'dev', port: 22 } };

function Card({ children }: { children: React.ReactNode }) {
  return (
    <Sheet variant="outlined" sx={{ borderRadius: 'sm', px: 1.5, py: 1.25, width: 480 }}>
      <Typography level="title-sm" sx={{ mb: 1 }}>
        devbox
      </Typography>
      {children}
    </Sheet>
  );
}

const Installing = ({ progress }: { progress: HostInstallProgress }) => (
  <Card>
    <HostOperationNotice
      operation={{ status: 'running', kind: 'install', startedBy: 'user', progress }}
      route={route}
      hostLabel="devbox"
      testId="story-install"
    />
  </Card>
);

const Failed = ({ failure }: { failure: HostInstallFailure }) => (
  <Card>
    <HostErrorDetail failure={failure} route={route} testId="story-install-failure" />
  </Card>
);

export const RuntimeProgress: Story = () => (
  <Stack spacing={1.5} sx={{ p: 2 }}>
    <Installing progress={{ phase: 'downloadingRuntime', receivedBytes: 34_200_000, totalBytes: 58_100_000 }} />
    <Installing progress={{ phase: 'uploadingRuntime', sentBytes: 21_700_000, totalBytes: 58_100_000 }} />
    <Installing progress={{ phase: 'verifying' }} />
  </Stack>
);

export const RuntimeFailures: Story = () => (
  <Stack spacing={1.5} sx={{ p: 2 }}>
    <Failed
      failure={{
        kind: 'runtimeDownloadFailed',
        reason: 'offline',
        detail: 'Could not download the Node runtime from nodejs.org: getaddrinfo ENOTFOUND nodejs.org',
        stderrTail: '',
      }}
    />
    <Failed
      failure={{
        kind: 'diskFull',
        detail:
          'devbox has 212 MB free in its home directory; installing the host program and its Node runtime needs 400 MB',
        stderrTail: '',
      }}
    />
    <Failed
      failure={{
        kind: 'runtimeMissing',
        detail: 'The Node runtime does not run on devbox',
        stderrTail:
          'b4m-host install: the Node runtime does not run on this machine (sh: bin/node: Permission denied). A home directory on a filesystem mounted noexec, or a system library older than Node.js 24 needs, stops it.',
      }}
    />
    <Failed
      failure={{
        kind: 'unsupportedLibc',
        detail:
          'devbox runs Linux with the musl C library (Alpine, for example); the Node runtime the host program runs on needs glibc, as Debian, Ubuntu, Fedora and most other distributions have',
        stderrTail: '',
      }}
    />
  </Stack>
);

/** What a machine that already runs the host program says when an update cannot be installed or its runtime is gone. */
export const ExistingHostFailures: Story = () => (
  <Stack spacing={1.5} sx={{ p: 2 }}>
    <Failed
      failure={{
        kind: 'unsupportedLibc',
        detail:
          'devbox runs Linux with the musl C library (Alpine, for example); the Node runtime the host program runs on needs glibc, as Debian, Ubuntu, Fedora and most other distributions have. The host program already installed on devbox keeps running as it is, but cannot be updated',
        stderrTail: '',
      }}
    />
    <Failed
      failure={{
        kind: 'nodeMissing',
        detail: 'The Node runtime the host program runs on is missing from devbox (exit code 9)',
        stderrTail: '',
      }}
    />
  </Stack>
);

export default { title: 'Hosts / Remote install' } satisfies StoryDefault;
