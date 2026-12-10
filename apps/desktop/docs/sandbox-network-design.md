# Network inside the shell sandbox

Design for issue #9975. Status: proposed, no production change yet. Sibling of
[approval-decision-design.md](./approval-decision-design.md), whose section 12.5 ("The sandbox")
this amends once the steps below land.

## 1. Summary

Today a shell command that needs the network runs outside the macOS sandbox. This design runs
most of those commands inside it instead. The sandbox keeps allowing loopback only. The app runs a
small filtering proxy on loopback, points the command at it through the usual proxy environment
variables, and the proxy connects only to hosts on an allowlist.

- **Mechanism:** an HTTP proxy in the Electron main process on `127.0.0.1`, handling plain HTTP
  and `CONNECT` tunnels, with no TLS interception. The current profile already allows outbound
  loopback, so the profile needs no new network rule.
- **Allowlist:** built-in defaults (git hosts, package registries, the project's own git remote
  host), plus user and per-project additions kept in the app's data folder, never in the repo.
- **Not proxy-aware programs** (plain `ssh`, database drivers, `ping`, Docker, cloud CLIs whose
  credentials the sandbox guards, JVM build tools) keep routing outside, as today.
- **Git over ssh** goes through the same proxy with an `ssh` `ProxyCommand`, using the ssh agent
  socket rather than key files.
- **Approvals:** no change to which calls ask. The gain is containment: on the measured logs,
  about half of all shell calls made with the sandbox on would move from "outside" to "inside".
  See section 6.

## 2. How commands are routed today

All paths are under `apps/desktop/src/main/chat/`.

- `tools/sandboxRouting.ts`, `networkReason(scan)`, flags a command as needing the network when
  any part:
  - names a program in `NETWORK_PROGRAMS` (`gh`, `curl`, `npx`, `ssh`, `aws`, `docker` and others);
  - uses a sub-command in `NETWORK_SUBCOMMANDS` (`git fetch/pull/push/clone/ls-remote/...`, package
    installs for npm, pnpm, yarn, bun, pip, uv, poetry, cargo, go, swift, composer and bundle);
  - is an outbound send the scan found (`rsync`, `socat`), or clones another computer's tree.
- `tools/shellTools.ts` sets `routedOut` when the sandbox is offered and the command needs the
  network or would sign with git. `sandboxPlanFor` then picks the protected-locations-only guard
  (or no sandbox) instead of the full profile. The log records `sandboxRoute: 'network' | 'signing'
  | 'nesting'` (`permissions/approvalReasons.ts`, `SandboxRoute`).
- A routed-out command is decided as an ordinary unsandboxed call. It does not raise
  `sandbox-escape`. That code is raised only when the model sets `unsandboxed: true` on a call that
  was not already routed out (for example after a sandboxed run failed).
- `tools/sandbox.ts`, `buildProfile`, writes the Seatbelt profile run through
  `/usr/bin/sandbox-exec`:
  - `(deny network*)`, then allow bind and inbound on `localhost`, and outbound to
    `localhost:*` except ports 22 and 5900;
  - allow Unix sockets under the shared roots and the profile's own folder;
  - DNS goes through a socket outside those rules, so a name outside the computer does not resolve.
- `tools/commandLaunch.ts`, `commandEnv`, drops `SSH_AUTH_SOCK` and `TMUX*` for a sandboxed run and
  sets `B4M_DESKTOP_SANDBOX=1`. `SandboxedCommand.env` exists but is unused today.
- Reads are open except the guarded folders (`~/.ssh`, `~/.aws`, `~/.config/gcloud`, keychains,
  Claude credentials and settings, the app's data folder). Writes are limited to the roots, their
  git folders, and temp.

## 3. Measurement

Source: the app's own approval logs (`approval-log.jsonl`) from Canary and dev builds, 2026-12-02 to
2026-12-10, shell calls in Approve for me with the sandbox setting on. Today's `scanShell`,
`networkReason` and `nestingReason` were re-run on every logged command. The re-run routing matched
the logged routing for every call. The set is larger than the one quoted in the issue (1,019 calls),
but has the same shape.

| | Issue | This replay |
|---|---|---|
| Shell calls with the sandbox on | 353 | 1,182 |
| Routed outside for network | 181 (51%) | 561 (47%) |
| Stopped for a card: routed out / ran inside | 18% / 8% | 18% / 8% |

How the 561 would fare under the default allowlist in section 4.3:

| | Without git over ssh | With git over ssh (4.5) |
|---|---|---|
| Stays inside (proxy-aware, listed host, credentials available) | 424 (76%) | 559 (99.6%) |
| Needs a host not on the default list | 2 | 2 |
| Not proxy-aware, stays outside | 135 (all git over ssh) | 0 |

- By program: `gh` 403 (72%), `git` 106 (`fetch`, `push`, `ls-remote`, `clone`), `pnpm install` 28,
  `npx` 19, one `curl`, one `./gradlew`.
- Hosts: almost all are `github.com`, `api.github.com` or `registry.npmjs.org`. The two outside the
  list were a deployment preview host (`curl`) and the Gradle/Maven hosts (`./gradlew`). `./gradlew`
  stays outside anyway (section 4.6).
- Caveats:
  - One user and mostly one repo dominate this set, so it overstates `gh`. Users who work with
    `ssh`, databases or cloud CLIs will see more calls stay outside.
  - 261 commands carry redacted segments and were classified from their visible parts.
  - `gh run view --log`, `pnpm install` and `npx` can reach hosts beyond the ones visible here, such
    as artifact storage, release downloads and browser CDNs. Section 4.3 lists them.

## 4. Design

### 4.1 Where the proxy runs

- In the Electron main process, as one module (`tools/sandboxProxy.ts`), started on first use. It
  listens on `127.0.0.1` on a port the OS assigns, refusing 22 and 5900. Nothing listens on other
  interfaces.
- Each sandboxed launch gets a per-call credential in the proxy URL
  (`http://call-<random>:x@127.0.0.1:<port>`). The proxy maps it to the session, call id and
  project, which drive the per-project list and the log. A request without a known credential
  gets `407`. The credential lives only for the call (foreground) or the process (`bash_background`).
- One proxy serves all windows and sessions. If it fails to start, sandboxed commands route
  outside as today, and the log says why.

### 4.2 What the command sees

`sandboxCommand` sets `SandboxedCommand.env`:

- `HTTPS_PROXY`, `HTTP_PROXY`, `ALL_PROXY`, and their lowercase forms, set to the proxy URL;
  `NO_PROXY=localhost,127.0.0.1,::1`, so dev servers and tests keep working.
- `npm_config_proxy` and `npm_config_https_proxy`, for npm-family tools that read only these.
- `GIT_CONFIG_COUNT` with `http.proxy`. For git over ssh, `GIT_SSH_COMMAND` too (4.5).
- `B4M_DESKTOP_SANDBOX_NETWORK=1`, so the failure note can say network runs through the proxy.

The profile is unchanged: outbound loopback is already allowed and names outside the computer
still do not resolve. So a program that ignores the proxy variables fails fast with "could not
resolve host" rather than reaching the network.

### 4.3 The allowlist

The list is matched on host name (exact, or `*.` suffix) plus port. Port 443 is allowed by default,
and port 80 only for plain-HTTP hosts on the list.

Defaults, shipped in code and shown read-only in Settings:

- GitHub: `github.com`, `api.github.com`, `codeload.github.com`, `*.githubusercontent.com`,
  `ghcr.io`, `pkg-containers.githubusercontent.com`, and the Actions log and artifact storage hosts
  that `gh run view --log` follows (verify the exact names in step 1).
- Other git hosts: `gitlab.com`, `bitbucket.org`.
- Registries: `registry.npmjs.org`, `registry.yarnpkg.com`, `pypi.org`, `files.pythonhosted.org`,
  `crates.io`, `index.crates.io`, `static.crates.io`, `proxy.golang.org`, `sum.golang.org`,
  `rubygems.org`, `formulae.brew.sh`.
- The host of each git remote of the project, read by the main process from the project's git
  config at session start (https or ssh form).

Additions:

- **User list:** Settings > Approvals > "Sandbox network". Hosts added here apply to every project.
- **Project list:** kept in the app's data folder, keyed by project path. It is never read from a
  file in the repo. A repo file would be writable by the sandboxed command itself, and a project
  could add hosts for anyone who opens it.
- **From a refusal:** when the proxy refuses a host, the tool result names it, and the chat shows
  a small "Allow <host> for this project" action. Adding a host is the user's click, never a
  model call.

A host not on the list gets `403` with a one-line body naming the host. The call is logged, and
the sandboxed command fails. The model may then retry with `unsandboxed: true`. That retry is a
`sandbox-escape` call and follows the mode table unchanged: it asks in Ask mode and Approve for
me, and runs in Full access.

### 4.4 HTTP and HTTPS

- **`CONNECT host:port`** (HTTPS, and any TLS client honouring the variables): the proxy checks the
  host and port against the list, resolves the name itself, and opens a byte tunnel. No TLS
  interception and no certificate injection, so certificate pinning and client certificates keep
  working.
- **Plain HTTP** (absolute-form request): the same host check, then the request is forwarded. The
  proxy drops `Proxy-Authorization` before forwarding.
- **Resolved addresses:** after resolving a listed name, the proxy refuses loopback, link-local and
  private ranges unless the user listed that exact host. An IP literal is refused unless listed.
- **Limits:** idle timeout, a cap on concurrent tunnels per call, and no request body inspection.

### 4.5 Git and ssh

- **Git over https:** honours the proxy variables. Credentials come from 4.7.
- **Git over ssh** to a listed host:
  - `GIT_SSH_COMMAND` runs `ssh` with
    `-o ProxyCommand="/usr/bin/nc -X connect -x 127.0.0.1:<port> %h %p"`, so the connection is a
    `CONNECT host:22` the proxy checks like any other. Port 22 is allowed only for git hosts on the
    list.
  - `-F /dev/null` and `-o UserKnownHostsFile=<app file>` keep `~/.ssh` unread. The app file holds
    the published host keys of the default git hosts, and the keys of the project's remotes, which
    the main process copies from the user's `known_hosts` at session start.
  - Authentication uses the ssh agent. The launch keeps `SSH_AUTH_SOCK` for these calls, and the
    profile allows that one socket path. A user with no agent, or whose key is not loaded, sees
    the call keep routing outside (detected before launch with `ssh-add -l` run by the main
    process).
- **Plain `ssh`, `scp`, `sftp`, `rsync` over ssh:** stay routed outside. Their destinations are
  arbitrary hosts, and they are the usual way to reach the user's own servers.

### 4.6 What keeps routing outside

`networkReason` splits into two outcomes. "Proxyable" runs sandboxed with the proxy. "Not
proxyable" routes outside, exactly as today. Not proxyable:

- Raw or non-HTTP clients: `ssh`, `scp`, `sftp`, `telnet`, `nc`, `ncat`, `netcat`, `socat`, `ping`,
  `ping6`, `dig`, `host`, `nslookup`, `traceroute`, `whois`, `ftp`, database CLIs and drivers.
- Daemons reached over a socket the profile does not allow: `docker`, `podman`.
- Tools whose credentials live in guarded folders: `aws`, `gcloud`, `gsutil`, `az`, and
  `terraform`, `tofu`, `pulumi` (provider credentials), `kubectl`, `helm`.
- JVM tools that ignore the proxy variables: `gradle`, `gradlew`, `mvn`.
- Git over ssh when no agent key is available (4.5), and every signing call (`sandboxRoute:
  'signing'`, unchanged).

Everything else in `NETWORK_PROGRAMS` and `NETWORK_SUBCOMMANDS` becomes proxyable, including `gh`,
`curl`, `wget`, `npx` and the package managers. A command mixing parts of both kinds routes
outside.

### 4.7 Credentials

The sandbox keeps the keychains, `~/.ssh`, `~/.aws` and `~/.config/gcloud` unreadable. The
network commands that stay inside get only what they need:

| Need | Grant |
|---|---|
| `gh` | The main process reads the token once per session (`gh auth token`, run outside the sandbox) and passes `GH_TOKEN` only to calls whose scan names `gh` or git over https to a GitHub host. Otherwise the call routes outside. |
| Git over https | `GIT_CONFIG_*` sets `credential.helper` to `!gh auth git-credential` for GitHub hosts, which reads `GH_TOKEN`. No keychain access. |
| Git over ssh | The agent socket only (4.5). Key files stay unreadable. |
| npm-family registries | `~/.npmrc` is already readable. Private registry hosts need a user or project list entry. |
| Cloud CLIs | None. They keep routing outside (4.6). |

The floor is unchanged. A command that sends a credential (`credential-outbound`) or deletes
remotely (`remote-delete`) asks in every mode, sandboxed or not.

### 4.8 What is logged

- **Per connection**, appended to `sandbox-network-log.jsonl` in the data folder (mode 0600, rotated
  like the approval log): time, session, call id, host, port, kind (`connect` or `http`),
  `allowed` or the refusal reason, bytes each way, duration. For plain HTTP it logs the method,
  never the path or headers.
- **Per call:** the approval log entry gains `sandboxRoute: 'proxy'` for proxied calls, and
  `networkHosts: [{ host, allowed }]` once the call ends. Reason codes stay append-only.
- **The tool result** of a call that hit a refusal names the refused hosts, so the model does not
  have to guess from an error message.

## 5. Fit with the approval redesign

- The decision record (#8929) asks in Approve for me for: a deny rule, the floor, an ask rule, the
  loop guard, and `sandbox-escape`. Everything else runs, including network sends.
- A routed-out network command is not a `sandbox-escape` call, so it already runs in Approve for
  me without a prompt. This design does not change which calls ask in any mode:
  - Ask mode asks as before.
  - Approve for me runs proxied calls inside, where it ran them outside before.
  - Full access: the sandbox is off unless the user turns it on. When on, the same routing
    applies, and a `sandbox-escape` retry runs without asking, as today.
- Prompts the proxy removes directly are the `sandbox-escape` retries a model makes after a
  sandboxed run fails for lack of network. Over the measured window there were 21 `sandbox-escape`
  asks. Nearly all were local work (git commits, migrations, test runs), and at most two came from
  network. So expect a small direct drop in prompts.
- The gain is containment. 47% of the calls made with the sandbox on ran with writes anywhere and
  the guarded folders readable. Under this design about 76% of them (99.6% with git over ssh) run
  with writes confined to the roots, the guarded folders unreadable, and network limited to listed
  hosts.
- Reason codes `outbound`, `outbound-write`, `remote-package` and `remote-clone` are still computed
  from the scan, and are unchanged in what they mean for each mode.
- Section 12.5 of the decision design defines "contained" as including "nothing leaves the
  computer". That changes to "nothing leaves the computer except to listed hosts through the
  app's proxy". Proxied calls are therefore not contained for the reasons that depend on no data
  leaving (the outbound family). They are contained for write-location and protected-location
  purposes.
- Decision (v1): a host refusal is a failure, not a prompt of its own. The model may retry with
  `unsandboxed: true`, which is an existing `sandbox-escape` ask in Approve for me, so no new
  prompt kind is added. A one-off "allow `<host>` once" prompt is not adopted.

## 6. Answers to the issue's questions

1. **Mechanism:** loopback HTTP and `CONNECT` proxy in the main process, set through proxy
   environment variables. The profile is unchanged (4.1, 4.2).
2. **Host list:** defaults in code, plus user and per-project lists in the data folder. Never a repo
   file. An unlisted host fails, and the retry follows the `sandbox-escape` row of the mode table
   (4.3).
3. **Programs that ignore the proxy:** route outside as today, chosen before launch. Any that
   slip through fail with "could not resolve host" plus the sandbox failure note (4.6).
4. **Credentials:** `GH_TOKEN` and a gh credential helper for GitHub calls, the ssh agent socket for
   git over ssh, nothing for cloud CLIs (4.7).
5. **Approval change:** no change to which calls ask. Section 12.5's "contained" is amended for the
   outbound family (5).
6. **Platforms:** section 8.
7. **Default on:** already decided for Approve for me on macOS (#9984). This design makes that
   default cover about half of network calls too, instead of routing them outside.

## 7. Risks

- **Sends to listed hosts:** a proxied command can still send data to a listed host, for example
  a gist or an issue comment. That is what it can do outside the sandbox today. The floor still
  asks for credential sends and remote deletes.
- **Hidden extra hosts:** package installs reach hosts the scan cannot see (postinstall downloads,
  browser binaries). Those fail inside the sandbox, and the user adds the host or the model
  retries outside. Measure the refusal rate on Canary before widening the defaults.
- **Token passed to the command:** `GH_TOKEN` is visible to every program in the call. It is
  passed only when the scan names `gh` or GitHub git over https, and the call is limited to listed
  hosts. That is narrower than today's routed-out run, which can read the keychain-backed token
  and reach any host.
- **Agent socket:** the call can ask the agent to sign for any loaded key, but it can reach only
  listed git hosts on port 22.
- **Proxy availability:** if the proxy is down, calls route outside as today, logged. A sandboxed
  command never has unfiltered network.
- **Performance:** one extra loopback hop per connection. Tunnels are byte copies, so there is no
  TLS cost.
- **sandbox-exec deprecation:** unchanged from #8953. If it disappears, the sandbox is not offered
  and none of this applies.

## 8. Platforms

- **macOS:** this design.
- **Linux (follow-up):** bubblewrap with `--unshare-net`, plus a Unix socket bound into the
  namespace and bridged to the same proxy, the approach other agent CLIs use. The proxy module and
  allowlist are shared. Only the launcher differs.
- **Windows:** no sandbox today. Setting proxy variables alone enforces nothing, so Windows keeps
  today's behaviour until it has a sandbox.

## 9. Steps

Each step is its own PR. Steps 1 to 3 change nothing a user sees.

1. **Proxy module:** `tools/sandboxProxy.ts` with `CONNECT`, plain HTTP, host and port matching,
   per-call credentials, address-range refusal and the connection log. Unit tests against local
   servers. Not wired to launches.
2. **Allowlist store and Settings:** defaults, user list, per-project list in the data folder,
   git-remote host discovery, Settings > Approvals > "Sandbox network" (read-only defaults,
   editable additions), behind a preference that is off on stable and on in prerelease builds.
3. **Routing split:** `networkReason` returns proxyable or not proxyable (4.6), with tests over
   the existing routing cases. With the preference off, both still route outside.
4. **Launch wiring:** `sandboxCommand` sets the proxy environment (4.2). Proxyable calls run with
   the full profile when the preference is on. Log `sandboxRoute: 'proxy'` and `networkHosts`.
   Update the sandbox tool description and failure note to name refused hosts. Darwin-only exec
   tests: a listed host via `curl` works, an unlisted host is refused, `nc` to a raw port fails.
5. **Credentials:** `GH_TOKEN` and the gh credential helper for GitHub calls. Darwin exec test for
   `gh api` and `git ls-remote` over https.
6. **Git over ssh:** `ProxyCommand`, agent socket in the profile, app-managed `known_hosts`, and the
   agent check before launch. Darwin exec test for `git ls-remote` over ssh.
7. **Refusal action:** "Allow <host> for this project" in the chat, and amend section 12.5 of
   [approval-decision-design.md](./approval-decision-design.md).
8. **Canary measurement:** re-run the section 3 replay on Canary logs, and report the inside or
   outside split, refusals by host, and `sandbox-escape` retries after a refusal. Turn the
   preference on for stable after one clean Canary week.
9. **Linux launcher (separate issue):** bubblewrap and the socket bridge (section 8).
