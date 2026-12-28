# Network inside the shell sandbox

Design for issue #9975. Status: proposed, no production change yet. Sibling of
[approval-decision-design.md](./approval-decision-design.md). This work does not edit that
document. The definition of "contained" in section 5 is carried into it by the decision kernel
switch (#9892).

## 1. Summary

Today a command that needs the network is routed outside the macOS sandbox. This design runs
most of those commands inside it. The sandbox keeps allowing loopback only. The app runs a small
filtering proxy on loopback, points the command at it through the usual proxy environment
variables, and the proxy connects only to hosts on an allowlist.

- **Mechanism:** an HTTP proxy in the Electron main process on `127.0.0.1`, handling plain HTTP
  and `CONNECT` tunnels, with no TLS interception. The current profile already allows outbound
  loopback, so the profile needs no new network rule. The one addition is the read grant's gh socket
  (4.11), allowed by its exact path for the call that owns it.
- **Allowlist:** built-in defaults (git hosts, package registries, the project's own git remote
  host), plus user and per-project additions kept in the app's data folder, never in the repo.
- **Not proxy-aware programs** (plain `ssh`, database drivers, `ping`, Docker, cloud CLIs whose
  credentials the sandbox guards, JVM build tools) keep routing outside, as today.
- **Git over ssh** to a listed host is rewritten to https for the call, so it uses the same
  proxy and credential helper.
- **Approvals:** no change to which calls ask.
- **Gain: containment.** On the measured logs, 47% of shell calls made with the sandbox on were
  routed outside for network. Under the default allowlist, 76% of those would run inside, or 99.6%
  with the ssh-to-https rewrite (section 3).

## 2. How commands are routed today

All paths are under `apps/desktop/src/main/chat/`.

- `tools/sandboxRouting.ts`, `networkReason(scan)`, flags a command as needing the network when
  any part:
  - names a program in `NETWORK_PROGRAMS` (`gh`, `curl`, `npx`, `ssh`, `aws`, `docker` and others);
  - uses a sub-command in `NETWORK_SUBCOMMANDS` (`git fetch/pull/push/clone/ls-remote/...`, package
    installs for npm, pnpm, yarn, bun, pip, uv, poetry, cargo, go, swift, composer and bundle);
  - is an outbound send the scan found (`rsync`, `socat`), or clones another computer's tree.
- `nestingReason(scan)` flags a call made only of programs that start their own sandbox (`nix`,
  `xcodebuild`, `swift build` and others). macOS cannot nest a second one, so such a call gets no
  profile.
- `tools/shellTools.ts` sets `routedOut` when the sandbox is offered and the command needs the
  network or would sign with git. `sandboxPlanFor` then picks the protected-locations profile (or no
  profile) instead of the full one. The log records `sandboxRoute: 'network' | 'signing' |
  'nesting'` (`permissions/approvalReasons.ts`, `SandboxRoute`).
- A routed-out command is decided as an ordinary call on that route. It does not raise
  `sandbox-escape`. That code is raised only when the model sets `unsandboxed: true` on a call that
  was not already routed out, for example after a sandboxed run failed.
- `tools/sandbox.ts`, `buildProfile`, writes the Seatbelt profile run through
  `/usr/bin/sandbox-exec`:
  - `(deny network*)`, then allow bind and inbound on `localhost`, and outbound to
    `localhost:*` except ports 22 and 5900;
  - allow Unix sockets under the shared roots and the profile's own folder;
  - for a call that is one `nix shell`, `nix develop` or `nix run` and nothing else (`nixDaemonCall` in
    `tools/sandboxRouting.ts`, read from the scan's parts), also allow outbound to the Nix daemon socket by its exact
    path and writes to Desktop's own Nix cache folder (`~/Library/Caches/bike4mind-desktop/nix`, made with mode 0700
    and passed to the call as `NIX_CACHE_HOME`), so these commands stay in the sandbox. Both are granted only when
    the running daemon says this user is not trusted: at each launch `tools/nixTrust.ts` runs the root-owned system
    client (`/nix/var/nix/profiles/default/bin/nix`) with no `NIX_*` variables and reads `trusted` from
    `nix store info --json --store daemon` (`store ping` on older Nix). Anything but an explicit 0 or false, an
    unsafe or missing client, and every other call get neither. The daemon can fetch over the
    network, so `shellApproval` does not count a
    marked call as contained and gives it an `outbound` reason, decided like any other call that can send data
    off this computer (a card in Ask mode; Approve for me and Full access run it);
  - DNS goes through a socket outside those rules, so a name outside the computer does not resolve.
- `tools/commandLaunch.ts`, `commandEnv`, drops `SSH_AUTH_SOCK` and `TMUX*` for a sandboxed run and
  sets `B4M_DESKTOP_SANDBOX=1`. `SandboxedCommand.env` carries the proxy
  variables (4.2) and, for a marked nix call, `NIX_CACHE_HOME`.
- The full profile keeps writes to the roots, their git folders and temp, and keeps the guarded
  folders unreadable (`~/.ssh`, `~/.aws`, `~/.config/gcloud`, keychains, Claude credentials and
  settings, the app's data folder).
- The full profile also keeps login token files unreadable: gh's config folder (`~/.config/gh`,
  `$XDG_CONFIG_HOME/gh`, `$GH_CONFIG_DIR`), `~/.git-credentials`, `~/.netrc` and
  `~/.docker/config.json`. On macOS, when the user has a gh config folder, the call gets an empty one of its
  own as `GH_CONFIG_DIR`. The approval check and the protected-locations profile do not use this list.

## 3. Measurement

Source: approval logs from development and pre-release builds, shell calls in Approve for me with the sandbox setting on. Today's `scanShell`,
`networkReason` and `nestingReason` were re-run on every logged command. The re-run routing matched
the logged routing for every call.

| | Issue | This replay |
|---|---|---|
| Shell calls with the sandbox on | 353 | 1,182 |
| Routed outside for network | 181 (51%) | 561 (47%) |
| Stopped for a card: routed out / ran inside | 18% / 8% | 18% / 8% |

How the 561 would fare under the default allowlist in section 4.3:

| | Without ssh support | With the ssh-to-https rewrite (4.5) |
|---|---|---|
| Stays inside (proxy-aware, listed host, credentials available) | 424 (76%) | 559 (99.6%) |
| Needs a host not on the default list | 2 | 2 |
| Not proxy-aware, stays outside | 135 (all git over ssh) | 0 |

- By program: `gh` 403 (72%), `git` 106 (`fetch`, `push`, `ls-remote`, `clone`), `pnpm install` 28,
  `npx` 19, one `curl`, one `./gradlew`.
- Hosts: almost all are `github.com`, `api.github.com` or `registry.npmjs.org`. The two outside the
  list were a deployment preview host (`curl`) and the Gradle/Maven hosts (`./gradlew`). `./gradlew`
  stays outside anyway (section 4.6).
- All 135 git-over-ssh calls went to `github.com`, which the rewrite in 4.5 covers.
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
- `GIT_CONFIG_COUNT` entries for `http.proxy`, the credential helper (4.7) and the ssh-to-https
  rewrite (4.5).
- `B4M_DESKTOP_SANDBOX_NETWORK=1`, so the failure note can say network runs through the proxy.

The network rules of the profile are unchanged in steps 1 to 6: outbound loopback is already
allowed, and names outside the computer still do not resolve. So a program that ignores the proxy
variables fails fast with "could not resolve host" rather than reaching the network. The only
profile change is the write denial in 4.3. The optional agent-socket route in 4.5 adds a socket
rule, and only if it ships.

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
- The host of each git remote of the project (https or ssh form), read by the main process from the
  project's git config once, before the first turn in the project runs any tool, and kept in
  `sandbox-network.json` (`fixRemoteHosts`). Chats, restarts, worktrees and subfolders of the same
  repository share that record. A remote added later on a listed host needs nothing. One on another
  host does not change the list: `git fetch <name>` keeps its route outside the sandbox, and a call
  the proxy refuses offers the "Allow <host> for this project" action below. If the config cannot be
  read, no hosts are recorded.

Additions:

- **User list:** Settings > Permissions > "Sandbox network". Hosts added here apply to every project.
- **Project list:** kept in the app's data folder, keyed by project path. It is never read from a
  file in the repo, because the sandboxed command could write that file.
- **Storage is a protected location:** both lists live in the app's data folder (the Electron
  userData folder, for example `sandbox-network.json`). The full profile already denies reads and
  writes there. The protected-locations profile gains a write denial for the same folder, so no
  shell command on a route that carries a profile can change the lists.
- **From a refusal:** when the proxy refuses a host, the tool result names it, and the chat shows
  an "Allow <host> for this project" action.
  - The action runs in the main process only, never as a model tool call.
  - It shows the exact host in ASCII, and in punycode for an internationalized name.
  - It offers only the host the proxy refused, never a value taken from other model output.
  - The action shows under the tool row, even when the call then ran again outside and succeeded
    (4.9). Allowing the host keeps the next run of that call inside the sandbox.

**Decision (v1):** a host not on the list gets `403` with a one-line body naming the host. The
call is logged, and the sandboxed command fails. The model may retry with `unsandboxed: true`.
That retry is a `sandbox-escape` call and follows the mode table unchanged: it asks in Ask mode
and Approve for me, and runs in Full access. No new prompt kind is added.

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
- **Git over ssh to a listed git host (first choice): rewrite to https for the call.**
  - The per-call git config sets `url.https://<host>/.insteadOf=git@<host>:` and
    `url.https://<host>/.insteadOf=ssh://git@<host>/` for each listed git host.
  - The call then goes through the proxy and the credential helper in 4.7. It needs no agent socket
    and no key files in the sandbox, and nothing in the user's git config or remotes changes.
  - It applies only where an https credential is available (today: GitHub hosts through `gh`).
    For other ssh remotes, the call keeps routing outside.
  - As built in step 5: github.com only, for a remote the command names as `git@github.com:` or
    `ssh://git@github.com/`. Other spellings (another user, a port, `github.com:o/r`) and a remote
    named only by its config name (`git fetch origin`) keep routing outside.
  - A read-grant call's `git fetch` and `git ls-remote` of the project's GitHub repositories go to
    the call's loopback git server instead, which attaches the login in the app (4.11).
- **Agent-socket route (later, separate step, only if the rewrite cannot cover a real case):**
  - `ssh` would run with a `ProxyCommand` that makes a `CONNECT host:22` to the proxy, with port 22
    allowed only for listed git hosts. macOS `/usr/bin/nc` cannot send `Proxy-Authorization`, so
    this route must also decide how the proxy authenticates that connection (for example a
    per-call port that skips the credential check, or a small shipped helper), and 4.1's rule that
    a request with no known credential gets 407 would need the matching carve-out.
  - `UserKnownHostsFile` would point at an app-managed file, and the call would get `SSH_AUTH_SOCK`.
- **Plain `ssh`, `scp`, `sftp`, `rsync` over ssh:** stay routed outside. Their destinations are
  arbitrary hosts, and they are the usual way to reach the user's own servers.

### 4.6 Routing order

`networkReason` splits into two outcomes: "proxyable" runs sandboxed with the proxy, and "not
proxyable" routes outside exactly as today. The routing tables are applied in this order:

1. **Nesting:** a call made only of nesting programs gets no profile. Unchanged.
2. **Signing:** a call that would sign with git routes outside with the protected-locations
   profile. Unchanged.
3. **Not proxyable:** if any part needs a program from the list below, the call routes outside
   with the protected-locations profile. Unchanged.
4. **Mixed:** a call with both proxyable and not-proxyable network parts is handled as step 3. It
   routes outside and keeps the protected-locations profile.
5. **Proxyable:** a call whose network parts are all proxyable runs under the full profile with
   the proxy. Any unread part: not proxyable (no network route).
6. **No network:** runs under the full profile. Unchanged.

Not proxyable:

- Raw or non-HTTP clients: `ssh`, `scp`, `sftp`, `telnet`, `nc`, `ncat`, `netcat`, `socat`, `ping`,
  `ping6`, `dig`, `host`, `nslookup`, `traceroute`, `whois`, `ftp`, database CLIs and drivers.
- Daemons reached over a socket the profile does not allow: `docker`, `podman`.
- Tools whose credentials live in guarded folders: `aws`, `gcloud`, `gsutil`, `az`, and
  `terraform`, `tofu`, `pulumi` (provider credentials), `kubectl`, `helm`.
- JVM tools that ignore the proxy variables: `gradle`, `gradlew`, `mvn`.
- Clients that log in from `~/.netrc` unasked, while that file exists: `wget`, `http`, `https`, `xh`.
- Git over ssh to a host the rewrite in 4.5 does not cover.

Everything else in `NETWORK_PROGRAMS` and `NETWORK_SUBCOMMANDS` becomes proxyable, including `gh`,
`curl`, `wget`, `npx` and the package managers.

### 4.7 Credentials

The full profile keeps the keychains, `~/.ssh`, `~/.aws`, `~/.config/gcloud` and the login token files
(section 2) unreadable. The network commands that run inside get only what they need:

| Need | Grant |
|---|---|
| `gh`, read-only on the project's repositories (macOS) | No login in the call: the read grant (4.11) attaches it in the app, per request. |
| `gh`, any other call | `GH_TOKEN`, read once per session by the main process (`gh auth token`). |
| Git over https to a GitHub host, including rewritten ssh remotes | `GIT_CONFIG_*` sets `credential.helper` to `!gh auth git-credential` for GitHub hosts, which reads `GH_TOKEN`. No keychain access. |
| npm-family registries | `~/.npmrc` is already readable. Private registry hosts need a user or project list entry. |
| Cloud CLIs | None. They keep routing outside (4.6). |

**Decision:** `GH_TOKEN` is placed in the environment of a proxied call only when the scan names
`gh` or a GitHub https remote, including a rewritten one. It is the same token a call routed outside
can use. It is never set for a call that has an unread sub-command.

**As built (step 5):**

- The main process reads the token with `gh auth token --hostname github.com`, outside the sandbox,
  with the user's own PATH and variables (`tools/githubToken.ts`). It keeps it in memory only, for
  10 minutes, and remembers a failed read for 1 minute, so a machine without gh does not run it for
  every call. The cache follows the account: it is keyed on the modification time and size of gh's
  `hosts.yml` (never its content), it is not kept when that file cannot be read, and it is dropped
  when any shell call naming `gh auth` finishes. It reads only for a call that could take the proxy route and names gh or a GitHub
  remote. It never runs a gh found (directly or through a link) under the call's writable folders,
  where a sandboxed command could have put one.
- `githubLoginUse` (`sandboxRouting.ts`): `required` for any `gh` part or an ssh GitHub remote,
  `optional` for a git part naming `https://github.com/`, `none` otherwise. A call that is not gh
  or git never gets the token. A `required` call gets the same login it has on its other route,
  and inside the sandbox it reaches only the allowed hosts. An `optional` call runs inside without
  it, so it gets the token only when it is git alone (beside `cd`).
- The login goes only to a call made of cd and of listed gh and git commands, each fully read and
  run by bare name. gh: `api`, `pr`, `issue`, `repo`, `run`, `release`, `search`, `workflow`,
  `label`, `status`, `gist`, on github.com, with no `--` pass-through. git: `fetch`, `pull`,
  `push`, `clone`, `ls-remote`, `remote` and `submodule update|init|sync`, with no option that sets
  config or names a program to run. The script also must not change program lookup (`PATH=`,
  `GH_HOST=`, a function or an alias) or name a token variable (`GH_TOKEN`, `GITHUB_TOKEN`, jq's
  `$ENV` or `env`). A call that also has `unset`, `[ ]`, `[[ ]]`, `(( ))` or `case` keeps the route it
  has without the login. Any other call keeps today's route.
- A second rule (`githubLoginWordsRule`) admits more, and the login goes to a call either rule
  admits. It runs the same checks over the words bash hands each program, read with the read
  grant's grammar (4.11, `plainScript`; inside double quotes only `$` and backtick are refused), so
  literal text in a quoted argument (a review body that says "env", `-f query=...`) no longer keeps
  a call off. Its programs are `cd`, `gh` and `git` alone.
- A gh part with a character bash may expand outside quotes (a brace, `*`, `?`, `[`, `$`, a
  backtick or a leading `~`), or with a `--jq` or `--template` option or a short cluster holding
  `q` or `t`, gets the login under the first rule only when the whole script also fits that
  grammar, which refuses all of them, so each gh word, option names included, reaches gh as
  written.
- Text filters beside gh (`grep`, `head`, `tail`, `sort`, `uniq`, `cut`, `tr`, `wc`, `echo` and
  `jq`) never get the login on this route: such a call gets it only through the read grant (4.11),
  where no process holds the token. A call with filters that the grant does not admit, a write
  among them, keeps today's route.
- On both rules, and on the read grant (4.11), no gh or jq part may read the environment
  (`readsEnvironment`): a jq filter, gh `--jq` or `--template` value, or gh short cluster holding
  `q` or `t`, whose words as bash hands them over hold `env` or `_TOKEN` in any spelling. A part is
  gh or jq when any of its words is, so a wrapper or a quoted program name does not hide it, and a
  `$'...'` or `$"..."` word anywhere in the call is refused rather than decoded.
  `GH_TOKEN` is set for the whole call, as the launch has one environment; on this route every
  program in the call is gh, git or `cd`.
- On both rules, a file a gh part reads and sends (`--input`, `--body-file`, a `key=@file` field,
  the files of `gist create`) must resolve inside the granted roots or the temp dirs, as the scan
  places it (`sendsFromOutside`). Any other call keeps today's route.
- A `required` call that neither rule nor the read grant admits keeps today's route, logged as
  `gh-call-shape` unless the app's last login read, still current, found none. gh is not run to find out.
- With no token, a `required` call keeps the `gh-credentials` deferral, so it routes as before. An
  `optional` one still runs inside without the token, as in step 4. `gh auth` always keeps the
  deferral: it manages the keychain login itself.
- The proxied call gets `GH_TOKEN`, and in command scope: an empty `credential.https://github.com.helper`
  (which drops the user's own helpers for github.com, such as the keychain one the sandbox cannot
  reach), then `!<gh> auth git-credential`, and the two `insteadOf` entries of 4.5.
- Every proxied call also gets an empty helper for the proxy's own address: git hands the per-call
  proxy login to its helpers once the proxy accepts it, and a keychain helper waits on a keychain
  the sandbox cannot reach.
- The tool result of a proxied run has the token, its base64 form and the base64 of
  `x-access-token:<token>` replaced by `[GH_TOKEN redacted]`. The approval
  log, the proxy log and the warnings never see it.
- If the token is gone between approval and the run, the call runs outside and the `proxy-run`
  line says `credentials-unavailable`.

### 4.8 What is logged

- **Per connection**, appended to `sandbox-network-log.jsonl` in the data folder (mode 0600, rotated
  like the approval log): time, session, call id, host, port, kind (`connect` or `http`),
  `allowed` or the refusal reason, bytes each way, duration. For plain HTTP it logs the method,
  never the path or headers.
- **Per call:** the approval log entry gains `sandboxRoute: 'proxy'` for proxied calls, and
  `networkHosts: [{ host, allowed }]` once the call ends (in a second line, see 4.9). Reason codes
  stay append-only.
- **The tool result** of a call that hit a refusal names the refused hosts, so the model does not
  have to guess from an error message. A refused call falls back (4.9), so the model sees only the
  result of the run outside. Since step 6 the call's row also lists each host refused on an HTTPS
  tunnel for not being on the list, with an "Allow <host> for this project" action (4.3).

### 4.9 Fallback to the run outside (step 4)

The proxied route must not add a prompt or turn a call that ran into a failure, so a failed proxied
run is run again as it would have run without the proxy (outside, with the protected-locations
profile). The model sees that one result, and no failure note or card from the first attempt.
`proxiedRunFallback` in `tools/sandboxNetwork.ts` decides:

- **A failure** is kept only when every connection went through the proxy and was allowed, the
  sandbox denied nothing that stops a command, and the output shows no network, proxy or credential
  error (inside, the keychain is unreadable, so a call signed in outside may not be). Anything else
  runs again outside.
- **A success** is kept, unless the proxy refused every connection it tried (`curl -s URL | jq`
  exits 0 on an empty body).
- **A timeout** is kept, so the wait is never doubled.
- **A stopped call** is not run again.

The run outside repeats any side effect the first attempt had (a `mkdir` that now finds its folder,
an append done twice). That is the price of never failing where the outside route would not; the
Canary measurement (step 7) counts fallbacks by reason to show how often it is paid.

Calls that would only fail inside and run twice take no proxied attempt at all. They keep the
`network` route, and the approval line records why in `proxyDeferred`, so step 7 can count what later
steps would move inside (`sandboxRouting.ts` `proxyDeferral`):

- `gh-call-shape`: a call that needs the GitHub login whose shape does not get it (4.7), when the
  app does not know the login to be missing.
- `gh-credentials`: a call that needs the GitHub login (any `gh` part, or an ssh GitHub remote) when
  the app cannot read one, and any `gh auth` call. gh is signed in through the keychain, which the
  full profile cannot read. Step 5 lifted the rest by handing gh `GH_TOKEN` and the credential
  helper (4.7).
- `store-outside-roots`: an install, add, sync or fetch by pnpm, npm, yarn, bun, pip (and
  `python -m pip`), pipx, uv, poetry, cargo or go, or a one-off run (`npx`, `dlx`, `uvx`), that writes a
  store or install target outside the writable roots. That covers `go get`, `go mod download`,
  `go install` and `cargo fetch`/`install`, and `cargo build`/`run`/`test` and `go build`/`run`/`test`,
  which fetch whatever the cache lacks. Each place is read from the manager's own variables, else its
  macOS default; a place it cannot see inside the roots counts as outside, as does one it cannot know
  (pip outside a virtualenv).
  Step 10 (4.10) moves npm and pnpm installs and one-off runs onto the proxy route; they defer now only as
  `store-unsafe` or `global-install`.

- The approval decision is made as for any network call, so no reason code, effect or card changes.
  Only the logged `sandboxRoute` reads `proxy` instead of `network`, and the line gains `callId`.
- The approval line is written when the decision is made, as before. When the call ends, a second
  line `{ event: 'proxy-run', callId, networkHosts, proxyFallback? }` follows; readers of decisions
  skip it. `proxyFallback` is one of `proxy-unavailable`, `credentials-unavailable`, `launch-failed`,
  `refused`, `sandbox-denied`, `no-proxy-traffic` or `network-error`.
- Only `bash_execute` takes the route. `bash_background` keeps routing outside, and the proxied
  attempt offers no move to the background, since a run in the background has no point at which to
  fall back. The run outside keeps the move offer.

### 4.10 Package installs inside the sandbox (step 10)

Issue #10330. Moves the npm-family part of the `store-outside-roots` deferral (4.9) onto the proxy
route. Same `sandboxNetwork` preference, no new setting, no new prompt, no change to which calls
ask: the decision is made exactly as for the network route today (5), only the run changes.
`tools/sandboxInstalls.ts` holds the decision and the launch check.

**Scope (v1):** `pnpm install|i|add|ci|dlx`, `pnpx`, `npm install|i|add|ci` and `npx`, run by
`bash_execute`. `npm exec`, `install-test` and `it` are not flagged as network calls (`networkReason`), so
they keep running in the full sandbox with no network, as before; moving them is a routing change
for a later step. These are most of the installs in the Canary approval log (pnpm
and npx; yarn, bun, pip and uv together are under 5% of install calls). Everything else in
`STORE_SUBCOMMANDS` keeps the `store-outside-roots` deferral: yarn and bun next if Canary shows the
fallback rate is low, and pip, pipx, uv, poetry, cargo and go later, because their targets hold
programs or environments (`~/.cargo/bin`, `GOBIN`, pipx and poetry environments) rather than a cache.
`bash_background` keeps routing outside (4.9: no point at which to fall back).

**What becomes writable.** Read from this app's own environment, never from the call:

| Folder | Granted to | Why |
|---|---|---|
| The user's pnpm store: `npm_config_store_dir`, else `$PNPM_HOME/store`, else `~/Library/pnpm/store` | a call with a pnpm part | A separate store would break projects whose `node_modules` was built from the user's, so it is not an option. |
| Desktop's npm cache, `~/Library/Caches/bike4mind-desktop/npm`, set as `npm_config_cache` | every npm-family install | npm's cache holds `_npx`, programs a later `npx` runs. The user's `~/.npm` stays read-only, so nothing a sandboxed run writes is executed by a run outside. |
| Desktop's pnpm cache, `~/Library/Caches/bike4mind-desktop/pnpm`, set as `npm_config_cache_dir` | a call with a pnpm part | The same, for pnpm's metadata and `dlx` cache. |

- Desktop's caches are made by the main process with mode 0700, beside its Nix cache and outside its
  protected data folder. They start cold, so the first install fetches metadata and `npx`/`dlx`
  packages once more.
- The full profile gains one `(allow file-write* (subpath ...))` per folder, beside the writable
  roots and before the protected-place denials, so a protected place inside one stays denied
  (Seatbelt: last match wins). Reads are unchanged: home is already readable.
- The run also gets `npm_config_maxsockets=16` and, with a pnpm part, `npm_config_network_concurrency=16`,
  half the proxy's tunnels per call (4.4); pnpm's own default can exceed the cap, and would then be
  refused and fall back.
- **The call never chooses what becomes writable.** A call that assigns, exports or unsets
  `npm_config_*` (any case), `PNPM_*`, `XDG_*` or `HOME` (including `env -u` and `env -i`), or passes
  `--store-dir`, `--cache`, `--cache-dir`, `--prefix`, `--userconfig`, `--globalconfig`, `--global-dir`
  or `--global-bin-dir` (also as `--config.<name>`, with `=` or as two words, before or after the
  subcommand), keeps the outside route with `proxyDeferred: 'store-unsafe'`. So does a call that
  changes manager settings itself: an npm-family `config set|delete|rm|edit` or `set`, or a write
  the scan sees to a file named `.npmrc` or `pnpm-workspace.yaml`. Variables are read from the script
  text, so a quoted mention counts too; options from each part's full words with bash's quoting
  applied (`"-g"`, `--"prefix"=/x`), since the scan's normalised part text drops options before the
  subcommand.
- **Settings stay read-only.** `~/.npmrc`, `$npm_config_userconfig`, `~/Library/Preferences/pnpm/rc`,
  `$PNPM_HOME` (global bin and pnpm's own copies) and the corepack cache are never granted. A store
  moved only by an `.npmrc` is not seen: the manager writes elsewhere, is denied, and falls back.
- **The store is granted only from an allowlist**, checked at approval and again at launch
  (`safeStore`). Every path in the check (the store, home, `PNPM_HOME`, the roots, the protected
  places) is compared as the native `realpath` spells it, which is the on-disk case, so a spelling in
  another case on a case-insensitive disk is the same place. The store must be an existing directory
  (the main process creates none of the user's folders) that is pnpm's default `~/Library/pnpm/store`,
  or lies strictly inside the app's own `PNPM_HOME`, or is a folder pnpm made: every entry a real (not
  linked) `v<digits>` folder or a regular dotfile, one of them with a real `files` folder. `PNPM_HOME` counts
  only when it is named `pnpm`, at least three levels deep, and neither home nor above it. And: no `.git` at or above
  it up to home; not inside a home dot-folder or `~/Library`, except `~/Library/pnpm` and the app's
  `PNPM_HOME` (which a Nix or XDG setup puts under `~/.local/share`); not holding home, `PNPM_HOME`, a
  settings file or a folder on `PATH`; at least three levels deep; and not overlapping a shared root or
  a protected place (Desktop's data folder, the protected-places table). Anything else:
  `proxyDeferred: 'store-unsafe'`. A store already inside a root needs no grant and runs inside, as
  before this step. At launch the store must
  resolve to the same real path and pass the same check, so one that vanished or was swapped for a
  link since approval falls back as `launch-failed`.
- **Global installs** (`-g`, also in a cluster such as `-gS`, `--global` with or without a value,
  `--location global` in either form) keep the outside route with `proxyDeferred: 'global-install'`:
  they write the global prefix and its bin folder.
- **pnpm aimed outside the roots:** a pnpm part whose `-C` or `--dir` (before or after the subcommand,
  as two words, `=` or attached) names a folder outside the roots and temp, or one the scan cannot read,
  keeps the outside route with `proxyDeferred: 'install-outside-roots'`, since inside it could only be
  denied and run again.
- **No GitHub login.** An install part is never gh or git, so `githubLoginAllowed` (4.7) never hands
  the login to a call with one, including installs of git dependencies; a test pins it.
- **What this grants:** a lifecycle script or `npx` package running inside can write the roots (as
  today), temp, the pnpm store and Desktop's caches, and nothing else in home: not shell startup
  files, `~/.ssh`, LaunchAgents, the user's npm cache or other projects' trees.

**Measured on macOS 26 with pnpm 10 (December 2026):**

- Inside the sandbox pnpm cannot hard-link from the store (`forbidden-link-priv`), so it copies:
  projects installed inside are not linked to the store. The install is whole, so those denials
  do not count towards fallback.
- npm's cache is not shared (Desktop's own), so its integrity check does not bear on the outside
  route.
- Live runs through the real proxy and profile with only `registry.npmjs.org` listed: `pnpm install`
  (esbuild, vite, typescript, react), `pnpm dlx`, `npm install`, `npx -y` all ran inside with no
  fallback. `npm install puppeteer` was refused `storage.googleapis.com` and
  `googlechromelabs.github.io` and fell back.

**Hosts.** No change to the default list (4.3). npm-family installs use `registry.npmjs.org`
and `registry.yarnpkg.com`; git and tarball dependencies use the GitHub hosts already listed.
Private registries come from the user or project list (Settings > Permissions > "Sandbox network").
Hosts that postinstall scripts download from (`nodejs.org` for node-gyp headers, browser and
binary CDNs) are not added: they are refused and the call falls back, and the log names them, so
Canary data decides whether any is worth a default.

**Fallback.** `proxiedRunFallback` (4.9) applies unchanged, plus one install rule, because an
install script often ignores a failed download or write and still exits 0: an install whose run
exits 0 still falls back when any connection was refused (`refused`), or when the sandbox denied a
write that stops a command (`sandbox-denied`; the harmless folders and pnpm's refused store links do
not count). A timeout is still kept. The run outside is the one the call would have had without this
step (outside, protected-locations profile), with no card and no failure note from the first
attempt. Installs are close to idempotent, so the second run mostly reuses what the first fetched.
When the first attempt ran (any reason but `launch-failed`, `proxy-unavailable` or
`credentials-unavailable`), the result ends with one plain line saying the install ran inside and
then outside, so its scripts ran twice.

**While fallback exists**, any install run inside that fails runs again outside, whatever made it
fail. Canary gets the fallback rate by reason and by session code; whether installs keep falling
back, or ask instead, is a later decision on that data, as for the rest of 4.9.

**Logged** (append-only fields, approval log only, no new file):

- decision line: `sandboxRoute: 'proxy'` (as today), or
  `proxyDeferred: 'store-unsafe' | 'global-install' | 'install-outside-roots' | 'store-outside-roots'`
  when the install keeps the outside route;
- `proxy-run` line (4.9): `networkHosts` with refused hosts, `proxyFallback` with its reason, and for
  an install `proxyWrites` (the granted folders, `~/` form) and `sessionCode` (whether the call runs
  code this session wrote, the `session-code` fact). A fallback with `sessionCode: true` is the case
  a later "ask instead of falling back" would target. The connection log (4.8) is unchanged.
- Canary measures per 100 shell calls: sandbox-escape asks, cards, failed shell calls, and
  fallbacks by reason, with the preference on versus off.

### 4.11 The GitHub read grant (step 11)

A call whose gh parts only read the project's own GitHub repositories runs inside the sandbox
without the login in its environment. The app attaches the login to each request it can check.

- **Grant per call:** `none` or `read`, decided at approval (`githubReadGrant` in
  `sandboxRouting.ts`) and logged on the approval line as `githubGrant`. Every process in the call
  can reach its socket, so `read` needs all of: macOS; every part of the call read by the scan;
  a pure read with no writes, but for the git fetches below; a script that fits a small grammar
  (`readGrantScript`): simple commands of plain words joined only by `&&`, `||`, `;`, `|` or a
  newline, each starting with `cd`, `gh`, `git`, `jq` or another text filter (`grep`, `head`,
  `tail`, `sort`, `uniq`, `cut`, `tr`, `wc`, `echo`; beside gh and no git) by bare name, with `2>&1`, `>/dev/null` and `2>/dev/null` the only
  redirects, and outside quotes no other shell character (no `$`, backtick, glob, brace,
  bracket, parenthesis, `!`, `#`, `<`, other `>`, a lone `&` or `~`), with no `$`, backtick,
  glob or `~` inside double quotes either; as many commands read by the grammar, not
  counting `cd`, as the scan lists, else no grant. So a subshell, a brace group, `if`, `case`,
  a loop, `time`, a test, a here-doc or a here-string gets no grant. Each gh command is a
  recorded read (`GH_READ_OPTIONS`: `pr view`, `pr list`, `pr diff`, `issue view`,
  `issue list`, `run view`, `run list`, `repo view`, `release list`, `workflow list`, and
  `gh api` REST reads), parsed once (`parseGhRead`) with only the options listed for it and
  none repeated; `gh api` takes no method option and exactly one endpoint, `repos/{owner}/{repo}`
  or below; `gh repo view` takes at most one repository, `[github.com/]OWNER/REPO` or its https
  URL; at least one gh command or git fetch; no assignment, function or alias that changes lookup; no
  `GH_REPO`, `GH_HOST` or token variable; no code or git hooks this session set up, and no
  session-code check that failed, as for the login route; and every repository the call names
  (`-R`, `--repo`, a github.com URL, the `gh api` endpoint, the `gh repo view` repository) in
  scope. A jq command has only
  options from a fixed list (`-r`, `-c`, `-e`, `-s`, `-n`, `-j`, `-a`, `-S`, `-M`, `-C`, `--tab`
  and their long forms, `--arg`, `--argjson`, `--indent`) and one filter that neither imports
  nor includes a module and names neither `modulemeta` nor `get_search_list`, so it reads only
  its standard input. Each other text filter has a fixed option list (`FILTER_SPECS`) and no file
  operand, so it too reads only its standard input: `grep -f`, `--files0-from`, `sort -o`,
  `sort --compress-program` and any redirect to or from a file get no grant. The lists hold only
  forms macOS's own tools parse as listed (`grep --context` takes its value only as
  `--context=N`). `gh api graphql` and any other gh
  command, including `gh pr checks`, `gh pr status`, `gh issue status`, `gh search` and
  `gh run view --log`, keeps the `GH_TOKEN` route of 4.7 unchanged, as does a call with a write.
  A gh version that sends a request the scope does not cover is withheld and falls back. The
  call runs with `GH_TELEMETRY=false` and `GH_NO_UPDATE_NOTIFIER=1`, so gh sends
  no telemetry or update check, and with `BASH_ENV`, `GH_FORCE_TTY`, `GH_PAGER`, `PAGER`,
  `GH_BROWSER`, `BROWSER` and `GH_REPO` set empty over the user's environment.
  A git command is a git report (`readOnlyGit`: `log`, `show`, `diff`, `status` and the like), or
  `git fetch` or `git ls-remote` (`gitGrantPart`) with no option that sets config, points git
  elsewhere or names a program, and no `src:dst` refspec, naming a plain remote name or none, whose URLs (resolved as in
  4.6, in the folder the part runs in) are all github.com repositories in scope. `clone`, `pull`,
  `push` and `submodule` keep their route unchanged. A fetch writes the repository's refs and
  objects, which the sandbox lets it; its config and hooks stay protected.
- **Scope:** the GitHub repositories named by the project's git remotes, read once when a chat
  starts its first turn in this run of the app (`fixChatScope`). A remote added later does not
  extend it, and a chat dropped from the app's cache keeps an empty scope rather than a new read.
- **Transport:** each `read` call gets its own unix socket and gh config folder in an app folder
  under `/private/tmp` that no sandboxed command may write. gh's `http_unix_socket` setting sends
  every request there as plain HTTP; `GH_TOKEN` is a placeholder, the update notifiers are off, and
  the config folder needs no write. The profile allows that one socket path. The socket closes and
  the folder is removed when the call ends.
- **Per request** (`githubGrant.ts`, `githubSocket.ts`): a request to `api.github.com` is
  classified and forwarded by the app to `api.github.com:443` only, from a target the app rebuilt:
  - REST: `GET` or `HEAD`, sent with no body, under `/repos/{owner}/{repo}/` for a repository in scope gets the login.
    Any other method, a method-override header, a path that is not canonical (a `%` escape or a
    `:` in a segment among them), or another endpoint
    goes out without it.
  - GraphQL: a body the reference parser reads, with query operations only and every top-level
    field a `repository(owner, name)` in scope (or a schema probe), sent to `/graphql` with no query
    string, gets the login. The app forwards
    the body it printed from the parsed document. A mutation, an unreadable body or any other
    top-level field goes out without the login.
  - Only a listed set of request headers is passed on (`accept`, `accept-encoding`, `user-agent`,
    `content-type`, `x-github-api-version`, `graphql-features`, `if-none-match`,
    `if-modified-since`, `time-zone`), less any the Connection header names; a rebuilt GraphQL body
    gets the app's own content type. Owner and name must be ASCII before the scope comparison.
    Nothing is sent for a call that ended while its login was read. Redirects are returned to gh,
    never followed.
  - A request to another host is tunnelled through the proxy as the call, so the allowlist and log
    of 4.3 and 4.8 apply, and it never carries the login.
- **git fetch through the app** (`githubGit.ts`): a `read` call with a git fetch also gets a
  loopback HTTP server of its own on `127.0.0.1`, on a random port, that closes when the call
  ends. Any local process can reach a loopback port, so every request must start with a random
  per-call path prefix, compared in constant time; a request without it is refused and nothing is
  sent. The call's command-scope git config rewrites `https://github.com/`, `git@github.com:` and
  `ssh://git@github.com/` to `http://127.0.0.1:<port>/<prefix>/`, sets an empty `http.proxy` for
  that address, drops credential helpers for github.com and the server, and sets
  `GIT_TERMINAL_PROMPT=0`, so git never asks the keychain or a prompt. The login is never in the
  call's environment, config or files. Per request (`classifyGitHubGitRequest`), only
  `GET /{owner}/{repo}[.git]/info/refs?service=git-upload-pack` and
  `POST /{owner}/{repo}[.git]/git-upload-pack` for a repository in scope get the login, as
  `Authorization: Basic` with `x-access-token`; receive-pack, LFS and every other path go out
  without it. Requests go to `github.com:443` over TLS with a listed set of headers (`accept`,
  `accept-encoding`, `content-type`, `content-encoding`, `content-length`, `git-protocol`,
  `user-agent`); bodies stream both ways, request bodies capped at 64 MiB; a connection idle for
  60 s is cut. Redirects go back to git unfollowed, so a renamed private repository fails and
  falls back. Nothing goes out when the call's allowlist lacks `github.com`. git applies one
  `insteadOf` rule per URL and prefers the user's own config on a tie, so a call whose repository
  config has an `insteadOf` rule naming github.com or a `remote.<name>.proxy` (which beats the
  call's empty proxy), or whose config cannot be read, gets no grant
  and keeps its other route. The server cuts its requests to github.com when the call ends. A gh
  read or `jq` before the fetch does not stop its remote from being resolved (4.5).
- **Logging:** each `api.github.com` request, and each request through the git server (host
  `github.com`, shape `/{owner}/{repo}/info/refs` and the like), is a `socket` entry in the connection log, and the
  proxy-run line carries `github`: the grant and, per request, the method, a shape (a REST path with
  no owner, name or number, or a GraphQL request's top-level field names), the reason, whether the login was attached, and the status.
- **Fallback:** a request that went out without the login and failed (any status outside 2xx but
  304) makes the run fall back
  (`login-withheld`). The call runs again outside, as 4.9; a granted call never writes here but
  for a git fetch, which only updates the same refs when it runs again. Running again outside is sound only while the scan reads
  every part of a read-grant call; a change that lets unread code take this route must stop the
  automatic re-run.
- **What gh sends:** recorded with gh 2.103.3 for the fitted reads above: REST `GET` under
  `/repos/{owner}/{repo}/` and GraphQL queries whose only top-level field is `repository`, plus
  `__type` probes. `gh pr checks` reads by node id, which the scope does not cover. None of them
  called `/user`, `/rate_limit` or `viewer`, so the scope does not cover those either. Withheld
  requests are counted from the log by shape to choose later additions.

## 5. Fit with the approval redesign

- **Policy (#8929 decision record).** In Approve for me, these ask:
  - a deny rule;
  - the hard floor;
  - an ask rule;
  - the loop guard;
  - `sandbox-escape`;
  - a signed-in site, once per site per chat.

  Everything else runs, including network sends.
- **Hard floor.** Every hard-floor code is computed from the scan and applies unchanged to a
  proxied call. The network-related ones include `force-push`, `remote-delete`, `publish`, `pr-merge`
  and `credential-outbound`.
- **No change to which calls ask.** A routed-out network command is not a `sandbox-escape` call, so
  it already runs in Approve for me without a prompt. In each mode:
  - Ask mode asks as before.
  - Approve for me runs proxied calls inside instead of routing them outside.
  - Full access: the sandbox is off unless the user turns it on. When on, the same routing applies,
    and a `sandbox-escape` retry runs without asking, as today.
- **Prompts removed directly** are the `sandbox-escape` retries a model makes after a sandboxed run
  fails for lack of network. Over the measured window there were 21 `sandbox-escape` asks. Nearly
  all were local work (git commits, migrations, test runs), and at most two came from network.
  Expect a small direct drop.
- **Gain: containment.** With the proxy, 76% of the network-routed calls (99.6% with the rewrite)
  run under the full profile: writes confined to the roots, the guarded folders unreadable, and
  network limited to listed hosts.
- **Effects and routes stay separate.** In the decision kernel, an effect says what a call does
  (`remote-write`, `foreign-code`, `unverifiable` and others) and is computed from the scan. The
  route (full sandbox, proxied, protected-locations only, none) is a fact about where the call runs.
  - A proxied call keeps every scan effect and reason code it has today. That includes `outbound`,
    `outbound-write`, `remote-package` and `remote-clone`.
  - "Contained" is a property of the route. It settles only `unverifiable` and write-location
    questions.
  - For the proxied route, "contained" means: writes land only where a plain write may, no
    protected location is writable, and network reaches only listed hosts through the app's proxy.
  - No new effect is added.

## 6. Answers to the issue's questions

1. **Mechanism:** loopback HTTP and `CONNECT` proxy in the main process, set through proxy
   environment variables. Network rules in the profile are unchanged (4.1, 4.2).
2. **Host list:** defaults in code, plus user and per-project lists in the protected data folder.
   Never a repo file. An unlisted host fails, and the retry follows the `sandbox-escape` row of the
   mode table (4.3).
3. **Programs that ignore the proxy:** route outside as today, chosen before launch. Any that
   slip through fail with "could not resolve host" plus the sandbox failure note (4.6).
4. **Credentials:** `GH_TOKEN` and a gh credential helper for GitHub calls, the ssh-to-https rewrite
   for GitHub ssh remotes, nothing for cloud CLIs (4.5, 4.7).
5. **Approval change:** no change to which calls ask. A proxied call keeps every effect and reason
   code. "Contained" stays a route property (5).
6. **Platforms:** section 8.
7. **Default on:** the sandbox is already on by default for Approve for me on macOS (#9984).
   Whether the proxy preference defaults to on in stable builds is for the maintainer to decide,
   after the prerelease measurement in step 7.

## 7. Risks

- **Sends to listed hosts:** a proxied command can send data to a listed host, for example a gist
  or an issue comment. The hard floor still asks for its codes on every route.
- **Hidden extra hosts:** package installs reach hosts the scan cannot see (postinstall downloads,
  browser binaries). Those fail inside the sandbox, and the user adds the host or the model
  retries outside. Measure the refusal rate on Canary before widening the defaults.
- **Token in the environment:** `GH_TOKEN` is visible to every program in the call. It is set only
  under the decision in 4.7, and the call reaches only listed hosts. A call on the read grant
  (4.11) has no login in its environment.
- **Proxy availability:** if the proxy is down, calls route outside as today, logged. A sandboxed
  command never has unfiltered network.
- **Performance:** one extra loopback hop per connection. Tunnels are byte copies, so there is no
  TLS cost.
- **sandbox-exec deprecation:** unchanged from #8953. If it disappears, the sandbox is not offered
  and none of this applies.

## 8. Platforms

- **macOS:** this design.
- **Linux:** bubblewrap, with the same proxy and allowlist; only the launcher differs
  (`tools/sandboxBubblewrap.ts`, `tools/sandboxBridge.ts`).
  - The whole file system is mounted read-only, the granted folders are bound writable, and the
    protected places are mounted read-only or hidden behind an empty folder or file. A call runs in
    its own network, pid, ipc and uts namespaces with a private `/tmp`, and the sockets that start a
    program outside it (container engines, D-Bus, the systemd manager, terminal multiplexers, LXD and Incus)
    are hidden.
  - `--unshare-net` leaves the call a loopback of its own and nothing else. A proxied call gets a Unix
    socket bound into the namespace at `/tmp/b4m-proxy.sock`; `socat` listens on the sandbox's loopback
    at the proxy's own port and forwards to it, so the proxy variables of 4.2 are the same. On the host
    the socket is a private-folder bridge to the proxy's loopback port, so the per-call login, the
    allowlist and the log are unchanged.
  - Offered only where `bwrap` runs with those namespaces (probed once; a missing or refused `bwrap` is remembered for the life of
    the process, so installing it takes effect after a restart, while a probe that timed out is retried after 30 seconds). A proxied route also needs
    `socat`; without it the proxy is reported unavailable and network calls route outside, as when the
    proxy fails to start.
  - Differences from macOS: the host's loopback is out of reach (a dev server or database on this
    computer, not one the command starts itself); there is no denial log, so a failed proxied run is
    judged from its output (`looksLikeSandboxFailure`); a background process does not outlive the
    command; Nix daemon access is not granted; setuid helpers such as `sudo`, `su` and `pkexec` do not work
    inside the sandbox (`bwrap` sets no_new_privs), including under the protected-paths profile.
  - Protected places are mounted by path, so each Claude config folder is mounted whole (its
    `orchestrations` and `todos` folders stay writable), a project's `.claude` folders are mounted read-only
    whole, and each `.git` is bound onto itself so it cannot be moved aside. The folders above each protected
    place that a command could rename are bound onto themselves too, so a place cannot be carried off by
    renaming its parent and recreated empty. The repositories and `.claude` folders under a granted folder
    are found by a scan. The
    Linux secret stores (`~/.local/share/keyrings`, `~/.password-store`) are hidden with the others. On Linux a call that may write
    through code the shell check did not read asks first (`containsUnreadWrites`), as it did before the sandbox was offered there.
  - The protected-paths profile that runs when the sandbox setting is off (`guard`) uses `bwrap` on Linux too:
    the host's file system (writable, with device nodes usable through `--dev-bind`) and network, with the
    protected places mounted read-only.
- **Windows:** no sandbox today. Setting proxy variables alone enforces nothing, so Windows keeps
  today's behaviour until it has a sandbox.

## 9. Steps

Each step is its own PR. Steps 1 to 3 change nothing a user sees.

1. **Proxy module:** `tools/sandboxProxy.ts` with `CONNECT`, plain HTTP, host and port matching,
   per-call credentials, address-range refusal and the connection log. Unit tests against local
   servers. Not wired to launches.
2. **Allowlist store and Settings:**
   - defaults, the user list and the per-project list in the data folder;
   - a write denial for that folder in the protected-locations profile;
   - git-remote host discovery;
   - Settings > Permissions > "Sandbox network", with read-only defaults and editable additions;
   - all behind a preference that is off on stable and on in prerelease builds.
3. **Routing split:** `networkReason` returns proxyable or not proxyable, applied in the order of
   4.6, with tests over the existing routing cases. With the preference off, both still route
   outside.
4. **Launch wiring:**
   - `sandboxCommand` sets the proxy environment (4.2), and proxyable calls run under the full
     profile when the preference is on;
   - log `sandboxRoute: 'proxy'` and `networkHosts`;
   - update the sandbox tool description and failure note to name refused hosts;
   - Darwin-only exec tests: a listed host via `curl` works, an unlisted host is refused, `nc` to a
     raw port fails.
5. **Credentials and ssh-to-https rewrite:** `GH_TOKEN` under the decision in 4.7, the gh credential
   helper, and the `insteadOf` rewrite for listed GitHub hosts. Darwin exec tests for `gh api`, and
   for `git ls-remote` against both an https and an ssh remote.
6. **Refusal action:** "Allow <host> for this project", main process only, per 4.3.
7. **Prerelease measurement:**
   - Re-run the section 3 replay on Canary logs.
   - Report the inside and outside split, refusals by host, and `sandbox-escape` retries after a
     refusal.
   - Whether the preference defaults to on in stable is for the maintainer to decide on these
     numbers.
8. **Agent-socket route (only if needed):** shipped only if step 7 shows ssh remotes the rewrite
   cannot cover (4.5).
9. **Linux launcher (#10076):** bubblewrap and the socket bridge (section 8). Linux exec tests (`*.linux.test.ts`): a
    listed host via `curl` works, an unlisted host is refused, and a raw connection fails.
10. **Package installs inside (#10330):** pnpm, npm and npx run under the full profile with the
    proxy, the pnpm store and Desktop's own npm and pnpm caches writable (4.10). Darwin exec tests:
    a store write works, a lifecycle-script write outside the roots and those folders is refused.
11. **GitHub read grant (#10397, macOS):** read-only gh calls on the project's repositories get the
    login per request through a per-call socket (4.11). Darwin exec tests against GitHub: a read on
    the project repository works inside with the login attached, one on another repository gets no
    login, and the call's environment and `gh auth token` show only the placeholder.
