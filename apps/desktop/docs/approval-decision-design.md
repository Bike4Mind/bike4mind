# Approval decisions: one function, decided per part

> Approve for me blocks on a deny rule; asks for the hard floor, an ask rule, the repeat-call guard,
> a sandbox escape and an un-named signed-in site; and runs everything else.

Desktop decides, before every tool call, whether to run it, ask the user, or refuse it. One
function makes that decision for every tool call and every mode. This document describes it: the
model, the order of the deciders, how parts combine, and which safety properties are held where.

The files:

- `src/main/chat/permissions/decide.ts` - the function, `MODE_TABLE` and `COVER`.
- `src/main/chat/permissions/decideCall.ts` - gathers the facts for one call and calls `decide`.
- `src/main/chat/permissions/decideInputs.ts` - turns what a tool reports (`partsFromEffects`) and
  what the rules and the chat say into the parts `decide` takes.
- `ChatService.awaitApproval` - acts on the answer.

## 1. Summary

- Every call becomes a list of **parts**: each sub-command of a script, each folder it reaches
  outside the granted ones, and the call as a whole. Each part carries **effects** from a closed
  set of 15.
- One table says what each mode does with each effect: allow, ask, or refuse. A second table says
  what a saved rule or an "Allow in this chat" answer may cover.
- One ordered list of deciders settles each effect of each part. The call runs only if every part is
  allowed.
- `decideCall` is the only path: `awaitApproval` has no order of its own. A card that is waiting is
  rechecked through the same `decideCall` when the rules or the chat's answers change.

## 2. Inputs and what acts on the answer

### 2.1 Inputs

| Input             | Produced by                                                                       | What it carries                                                                                                                                                                                                                                                            |
| ----------------- | --------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Approval prompt   | each tool's `approval()`; for the shell, `shellApproval` in `tools/shellTools.ts` | the effects each part has (`ApprovalPart.effects` per sub-command, `ApprovalPrompt.effects` for the call), reason codes and sentences for the card and the log, `allowOnce`, `irreversible`, `repeatSafe`, `namedSite`, `always` (sub-commands, folders, namespace, shape) |
| Shell scan        | `scanShell` in `tools/shellScan.ts`                                               | facts only, no verdicts: per sub-command `coverable`, `opaque`, `unread`, `outbound`, `envFiles`, `deletes`; per script `readOnly`, `writes`, `directories`, `unreadScript`, `setsEnvironment` and more                                                                    |
| Floor             | `permissions/hardFloor.ts`                                                        | whether the command is on the refuse list; whether the call is a floor item. `decideCall` adds `protected` to the call part of a call the floor holds when the tool did not report it, so hardFloor.ts stays the one list of floor items                                   |
| Rule verdict      | `PermissionRuleSet` in `permissions/rules.ts`                                     | `evaluate`: deny, ask or allow for the call; `shellParts`: the allow rule covering each sub-command; `coversFolder`                                                                                                                                                        |
| Chat allowances   | `ApprovalGate`                                                                    | an answer for the exact call, remembered sub-command patterns, a remembered command shape, allowed folders                                                                                                                                                                 |
| Mode              | the conversation                                                                  | Ask, Approve for me (`auto`), Full access                                                                                                                                                                                                                                  |
| Repeat-call guard | `DoomLoopTracker`                                                                 | the same effectful call three times in a row                                                                                                                                                                                                                               |
| Named site        | the user's own typed messages in the chat                                         | a signed-in site the user named                                                                                                                                                                                                                                            |

### 2.2 What `awaitApproval` does with the answer

| Answer | Outcome                                                                                                                                                                                                                                                                                                                                                       |
| ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| deny   | refused without a card: a deny rule names a part, or the floor refuses the call                                                                                                                                                                                                                                                                               |
| allow  | runs; the approval log records who allowed it: a whole-call allow rule, a chat allowance, a named-site waiver (`{kind:'named-site', host}`), part rules, or the mode. In Approve for me, a call allowed only by the mode or the named-site waiver whose turn was stopped before it was decided does not run: it goes to the card, which settles it as stopped |
| ask    | a card naming the parts that are not allowed                                                                                                                                                                                                                                                                                                                  |

A tool's own check can also refuse a call outright (a path outside every granted root), and an
interactive tool (a question, a folder request, an MCP server's configuration) shows its own card
and never reaches the function.

## 3. The model

### 3.1 Parts

A call is a list of parts. A shell call has one `command` part per sub-command, one `folder` part
per folder it reaches outside the granted ones, and a `call` part for anything true of the script
as a whole. Any other tool call is a single `call` part. A call no tool gates has one part with no
effect.

Each part carries its effects, the strongest rule that names it, the widest chat allowance that
covers it, and `once` when consent to it is never remembered. Tools report the effects; the reason
codes they also report (`APPROVAL_REASON_CODES`) stay for the card's wording and the log, as the
finer label beneath the effect.

### 3.2 Effects

The set is closed: a new reason to stop must be one of these or a deliberate addition to the table.

| Effect          | Meaning                                                                                                               |
| --------------- | --------------------------------------------------------------------------------------------------------------------- |
| `read`          | Only observes, inside the granted folders                                                                             |
| `write`         | Changes things inside the granted folders                                                                             |
| `write-outside` | May write in a folder outside the granted ones                                                                        |
| `secret-read`   | Reads a file that usually holds secrets                                                                               |
| `remote-write`  | Changes something on another system (an outbound write, an MCP tool that changes things)                              |
| `discard`       | Throws away local work or caches wholesale                                                                            |
| `foreign-code`  | Runs code the project does not pin (a remote package, a remote clone, a git program)                                  |
| `guarded`       | A tool's own reason to stop, with no finer class; also a sub-command beside one with an effect of its own (section 5) |
| `unverifiable`  | The app cannot read what the command does (section 8)                                                                 |
| `unread-write`  | May write through code or to a target the app did not read, and no sandbox profile contains it (section 8)            |
| `consent`       | The risk is not one a mode is a decision about (git signing, an unreadable WSL command)                               |
| `identity`      | Acts as the user on a signed-in site                                                                                  |
| `escape`        | Runs outside the sandbox the conversation is in, at the model's request                                               |
| `protected`     | A hard-floor item                                                                                                     |
| `irreversible`  | Cannot be undone                                                                                                      |
| `refused`       | On the refuse list                                                                                                    |

There is no separate network-read effect: no mode treats a network read differently from a local
one, so `outbound` is card context. Reading a secret and sending data in the same script is a
floor item (`credential-outbound`). What can be redone (`discard`: a mode may decide it) is kept
apart from what cannot (`protected`, `irreversible`: only the user decides). Several effects share
one row of the mode table; they stay separate because the card and the log read better with the
specific effect, and because a policy change is then one cell.

### 3.3 The mode table

| Effect                                                                                                          | Ask    | Approve for me | Full access |
| --------------------------------------------------------------------------------------------------------------- | ------ | -------------- | ----------- |
| `read`, `write`                                                                                                 | ask    | allow          | allow       |
| `write-outside`, `secret-read`, `remote-write`, `discard`, `foreign-code`, `guarded`, `unverifiable`, `consent` | ask    | allow          | allow       |
| `identity`, `escape`                                                                                            | ask    | ask            | allow       |
| `unread-write`, `protected`, `irreversible`                                                                     | ask    | ask            | ask         |
| `refused`                                                                                                       | refuse | refuse         | refuse      |

This is `MODE_TABLE` in `decide.ts`, and it is the whole mode policy. Approve for me has two more
conditions that are not in the table: the repeat-call guard and the named-site waiver (section 4).
Full access has no repeat-call guard, no sandbox-escape ask and no signed-in-site ask.

### 3.4 What a rule or a chat allowance may cover

| Effect                                               | Allow rule | "Allow in this chat"                                          |
| ---------------------------------------------------- | ---------- | ------------------------------------------------------------- |
| `read`                                               | yes        | exact call, pattern, shape, folder                            |
| `write`                                              | yes        | exact call, pattern, shape                                    |
| `write-outside`                                      | yes        | exact call, folder                                            |
| `secret-read`                                        | yes        | exact call; a pattern given on a card that showed this reason |
| `remote-write`, `discard`, `foreign-code`, `guarded` | yes        | exact call                                                    |
| `unverifiable`                                       | yes        | exact call, shape                                             |
| `unread-write`                                       | yes        | exact call                                                    |
| `consent`                                            | yes        | exact call                                                    |
| `identity`                                           | yes        | exact call                                                    |
| `escape`                                             | no         | none                                                          |
| `protected`                                          | no         | exact call, given on its own floor card                       |
| `irreversible`                                       | no         | none                                                          |
| `refused`                                            | no         | none                                                          |

This is `COVER` in `decide.ts`. A saved signed-in site rule, `BrowserSite(domain:<host>)`, is an
ordinary allow rule for the `identity` effect. Whether a given rule matches a given sub-command
stays the rule set's job (`PermissionRuleSet.shellParts`), including its own limits: a sub-command
the scan could not normalise needs an exact rule, an unreadable form needs a rule that names it,
and nothing that reaches a permission file is covered. A part marked `once` accepts no chat
allowance.

A rule or a remembered pattern covers a single sub-command only on a script the scan decides part
by part (`byPart` or `byPartWithRules`), and only when nothing holds the call as a whole
(irreversible, once only, an ask rule, the floor); `decideCall` reports this as `perPart`. Any
other call is settled whole: an allow rule for the whole call covers each of its sub-commands,
remembered patterns cover them only when every sub-command is covered and the tool found no reason
to ask (`askInAuto`), and folder grants still cover folder parts.

### 3.5 Protected places

`protected` (section 3.2) is decided from one table, `permissions/protectedPlaces.ts`. A place is
protected when loading it changes how Claude or Desktop behaves. Each entry has a scope (`app`,
`home`, `managed`, `project`), a name pattern, a kind (`code`, `permissions`, `instructions`,
`credentials`), whether it is readable and the loader that reads it. The shell check, rule coverage,
the file tools' refusals, the full sandbox profile, the guard profile and the relocated config
folder all read this table; none keeps a list of its own, and
`protectedPlaces.consumers.test.ts` runs every consumer against every entry.

Under the config folder (`~/.claude`, or the folder `CLAUDE_CONFIG_DIR` names):

- protected: every file directly in the folder; the subfolders `skills`, `agents`, `commands`,
  `hooks`, `plugins`, `output-styles`, `rules`, `projects`, `scheduled-tasks`, `shell-snapshots`,
  `sessions`, `ide`, `file-history` and names starting `daemon`; and `~/.claude.json*`. Deleting,
  renaming, moving or linking the folder itself, and a recursive write whose target contains an
  entry, are protected too. Paths are compared after links are resolved.
- released: any other subfolder (`orchestrations`, `plans`, `todos`, a skill's own state). It
  follows the ordinary write rules, so an ask there can be saved and inside the sandbox it is
  contained like any other path. A name directly in the folder that is not an existing real folder
  counts as a file, so a new top-level file is protected; a folder made there is released. One
  exception: in the full macOS sandbox, a missing `orchestrations` or `todos` in an existing
  config folder that is not a link is released too when the command's only writers are `mkdir`
  and printers, and every path those writers name below that folder, apart from redirect targets,
  is one the sandbox can create or lies under an existing folder. The exception does not apply
  when the config folder is or holds the home folder, or when it lies in a protected subfolder of
  another config folder.

Under a project folder:

- asked about: `.mcp.json*`; the `.claude` subfolders `hooks`, `skills`, `commands`, `agents` and
  `output-styles`; and `.bike4mind/commands`. Unlike the config folder's places, the file tools ask
  about a write here (reason `protected-location`, in every mode, never covered by a saved rule)
  instead of refusing it, and a shell write to the same place asks with the same code. Both sandbox
  profiles deny these writes, so a command that runs without asking cannot change them.
- released: any other file or folder in the project, including other `.claude` subfolders.
- quiet: reading these places, staging them with `git add`, and running a skill's own script.
- a `git pull`, or a `git merge` or `git rebase` of fetched commits, is checked before it starts: Desktop fetches
  first, then compares the incoming file names with these places. If none is touched the call runs unchanged under
  the same sandbox profile. If one is, the call is not started; the model is told which files, and sending the same
  call again in that turn asks first.
  Only three shapes are read for certain: plain git parts, git parts with `-C <folder>`, and one `cd <folder>` as
  the first part, joined by `&&`, before them. A folder word is certain when it is printable ASCII, has no `..`
  and no symlink component, every component is an enterable folder, the start folder is its own realpath, and
  CDPATH (read from the environment the command gets) does not apply. Any other plain chain that updates does not
  start and asks on the retry: a `cd` with `;`, `pushd`, a second or later folder change, a shell-state step, a
  git step before the update that can change its branch, upstream, remote or mode (only `fetch`, `status`, `log`,
  `diff`, `show`, `rev-parse` and `branch --show-current` may come before it), a folder it cannot place, or a character other than ASCII and letters
  and digits of any script (so an accented branch name is quiet). Whichever part causes it, it counts wherever it
  sits; ordinary steps after the last update, such as an install, do not. Calls holding quotes, pipes or
  substitutions, and calls with a step before the update that is not git, run unread, as before. Words split on
  space and tab only, as bash does.

Unchanged: a command the scan cannot follow that names `.claude` anywhere still asks every time
(`settings-write-unfollowable`); a followed command is judged by the paths it reaches. A write the
user asks for into a protected place (creating a skill) asks on every call. A test enumerates the
paths Desktop's loaders read and fails when one is not covered by an entry.

## 4. The decider order

Each part first meets its deny rule. Then each effect of the part goes through the same list; the
first decider with an answer wins.

0. **Deny rule.** A deny rule that names the part denies it.
1. **Hard floor.** `refused` denies. `protected` and `irreversible` ask, in every mode. The one
   exception is a `protected` part whose exact call the user allowed in this chat on its floor
   card, with no ask rule naming it.
   **Floor cover** (`permissions/statedConsent.ts`). A `protected` effect also runs, with no ask rule
   naming the part, when every floor stop of the call is `pr-merge` or `force-push`, each bound to one
   target (no assignment or wrapper before the program, no `cd`, no run-time words, no nested script), and:
   - for each always-ask part a rule the user saved in the app (`desktop-user` or `desktop-project:`
     source) covers that part's own words and spells out the action (`gh pr merge`, or `git push` with
     a force flag), in every mode (step `floor-rule`); the cover reaches those parts only (and the call
     part, where a force-push's stop sits), and every other part takes its own rules, allowances and
     mode as it would alone; or
   - for a single `pr-merge` only, in Approve for me or Full access, the message that opened the
     running turn was typed by the user in this session and has a sentence of one fixed shape (an optional
     lead-in such as "ok" or "can you", the merge verb, one target and an optional short tail such as
     "now"), where the target is this PR's number or URL, or "it" / "this PR" for the PR the app tracks
     for the chat, with no negation, condition or question. The sentence may instead name several PRs
     ("merge #12, #13 and #14", "merge PRs 12 and 13"), joined only by commas and "and": a range,
     an exception, "it" in the list, a bare number without "PRs", a URL of another repository or a
     request to delete the branch makes the whole message ask. The message must say only that: every other
     sentence, before or after it, is a closer from a fixed list ("thanks", "cheers", "lgtm", ...) as
     written; a single line break does not end a sentence
     (step `instructed`). The merge must be the whole call (an assignment alone counts as a part), run in the chat's folder and its github.com
     repository, where `gh` given no `--repo` picks `origin` (`writesOwnRepository`), with no change
     to the repository's git config and no PR bound for the chat after the message was typed
     (`ChatService.chatPlace`); `--delete-branch` only when the message asks to delete the branch.
     Each named PR is its own call and runs once per message. Relay, automatic, loop, skill and seed
     turns and earlier turns carry no instruction, and neither does a suggested next prompt sent
     unedited (`ChatService.offeredSuggestions`, kept in memory per session; typing the same words asks too). A sub-agent's session reads only what the user typed
     in that session, never its brief or the root chat's text; if its brief was never stored as a turn,
     the brief is handed back to that composer, so nothing sent there counts
     (`typedUserText.ts` `currentTurnTypedText`). A message still being accepted, waiting in the queue, or promoted
     with "send now", already ends the instruction. A force-push is never covered by an instruction.
   The repeat-call guard still asks first, a deny or ask rule on any part still wins, and every other
   effect of the call is decided as usual.
   `irreversible` and `refused` are never covered. The log records `{kind:'instructed', targets,
   messageId}` (never the text) or the rule, plus `coveredFloor {by, codes}`.
2. **Ask rule.** An ask rule that names the part asks.
3. **Allow rule.** An allow rule that covers the part allows it, in every mode, if the effect
   accepts a rule.
4. **Chat allowance.** An "Allow in this chat" answer allows it, if the effect accepts that kind of
   answer and the part is not `once`.
5. **Repeat-call guard** (Approve for me only). If the same effectful call was repeated and the
   tool does not mark it `repeatSafe`, an effect other than `read` asks.
6. **Named-site waiver** (Approve for me only). An `identity` effect runs when the site is named in
   text the user typed in this chat and acting on it is the call's one reason to ask (`signed-in-site`
   is the prompt's only reason code); a part carrying any other guarded effect beside `identity` is
   not waived. The log records `{kind:'named-site', host}`. The repeat-call guard above still asks
   first.
7. **Mode table.** Allow, ask or refuse, per section 3.3. In Approve for me this means `escape` and
   `identity` (a signed-in site no one named) ask and everything else runs; Full access allows all
   but the floor; Ask mode asks for everything.

A part with several effects is as allowed as its least allowed effect. A part with no effect is
ungated: only a deny or an ask rule can stop it. Each decision records the step and the effect that
settled it (`DecisionStep`: `ungated`, `deny-rule`, `floor`, `ask-rule`, `allow-rule`,
`chat-allowance`, `loop`, `named-site`, `instructed`, `floor-rule`, `mode`), which the card and the
log read. There is no AI
judge anywhere in the order.

## 5. Combining parts

- Any part denied: the call is refused.
- Otherwise any part asks: the call asks. The card names exactly the parts that are not allowed,
  each with the decider and the effect that stopped it.
- Otherwise the call runs. A call with no parts is ungated and runs.

Deciding per part is sound because it never allows more than the same parts sent as separate
calls would be allowed. State that crosses parts is already excluded from a part's cover: a script
that sets the environment, or that the scan cannot follow as a whole, has no coverable part, and
effects that only exist in combination (a secret read plus an outbound command) are reported on the
`call` part.

One rule keeps a script from carrying a part past the effect beside it. When a sub-command has an
effect of its own that stops Approve for me (`remote-write`, `discard`, `foreign-code`), every other
sub-command the tool does not vouch for as a readable read carries `guarded`: it takes a rule, or
the same answer as the effect. A read the tool vouches for still rides on the mode. The shell tool
attaches this when it reports effects (`guardBesideEffects`).

## 6. Reason codes

The tool reports the effects; the reason codes it also reports are the finer label for the card and
the log. Codes are never removed from `APPROVAL_REASON_CODES`, so old log lines keep their meaning.
A code that stops no mode is card context and has no effect (`outbound`, `recursive-delete`,
`session-code`, `git-hooks-changed`, `script-unchecked`). Every decided part is logged with its
step and its effect.

## 7. What the function consumes and does not re-implement

The shell scan, the rule set and its matching, the Claude Code settings reader and its trust gate,
the floor and effect detectors, the sandbox routing, the chat allowance store, and the repeat-call
tracker. `decide` only orders the facts they produce.

## 8. Commands the app cannot fully read

The shell scan counts every word it cannot resolve ahead of the run. Such a command is held on the
call as a whole, with the effect `unverifiable`, not placed on one sub-command. In the mode table
`unverifiable` is asked only in Ask mode; Approve for me and Full access run it, and a rule or an
"Allow in this chat" (exact call, or the command's shape) covers it. This holds for each shape the
scan reports as unread: an operand or target computed at run time, a request word, a git command
that rewrites the work tree, and code whose name or text is computed (`$CMD args`, `eval "$X"`).
When there is no scan at all, the call is `unverifiable` too.

When the sandbox contains the command (the sandbox is on, the command is not routed out of it, and
no unread sub-command is git) the scan's `unfollowable` is not raised.

### 8.1 Contained or asked

A shell call that may write locally through something the scan did not read either runs under a
profile that contains its writes, or asks in every mode. The tool raises `unread-write` (effect
`unread-write`, asked in Ask, Approve for me and Full access) when all three hold:

1. **Not contained.** The routing plan the launch uses (`sandboxPlanFor`, including a call that
   leaves the sandbox once approved on its protected-location card) is not one that contains
   unread writes: `containsUnreadWrites(plan)` in `sandboxRouting.ts`. On macOS two profiles do: `full`
   (the sandbox), and `guard` (the sandbox setting off, and a call the sandbox routes out
   for the network or for signing), which denies every protected place in the shell check's table by name.
   A command run under the protected-paths profile is treated as contained there. On Linux neither does,
   so an unread write asks under both. `guard-engine` is not:
   it leaves the agent CLIs' memory and config writable and is chosen only for a fully read call,
   so a call that is not fully read and were given it would still ask. `none` (Windows, a
   WSL folder, no `sandbox-exec` or `bwrap`, a nesting program, an approved escape) never is. So on macOS two kinds of call run under no
   profile and, when not fully read, ask in Approve for me and Full access: a command that asks to
   run outside the sandbox, and a command made only of programs that start their own sandbox (a
   build tool, say, with an output redirect to a target the scan cannot place).
2. **Not read-only.** The scan does not report the call as only reading.
3. **Writes through what the scan did not read** (`scanWritesUnread` in `shellScan.ts`): no scan at
   all; code the scan does not read (inline interpreter code, a shell reading its script from
   standard input, a dynamic `eval`, a nested script it could not fold, a sed or awk script that
   writes or runs something itself, `BASH_ENV`/`ENV` or `--rcfile`/`--init-file` startup files, a
   folder it cannot place from which a later program may run: ahead of git, in a `PATH=` prefix, a
   `PATH=` or `PATH+=` statement or `export`, or `hash -p`); or a write, delete or mode change
   whose target it cannot place: a computed target, or a relative one after a directory change it
   lost, as the target of a redirect, `tee`, a copy, move or link, `dd of=`, `touch`, `mkdir`,
   `truncate`, `chmod`, `chown`, `chgrp`, `rm`, `rmdir`, `unlink` or `shred`; a writer `find`
   runs under a root it cannot place, or with such a target; the names `xargs` or `parallel` feeds
   a writing program from a list the scan could not check; or a git subcommand that writes the
   work tree or the repository (`reset`, `checkout`, `restore`, `rm`, `clean`, `stash`, `apply`,
   `am`, `merge`, `pull`, `switch`, `add`, `commit`) in a repository named by `-C`, `--git-dir` or
   `--work-tree`, or reached by a directory change, that it cannot place. A target is placed when
   it resolves through an assignment of literal text or a `for` loop over literal words or a glob
   of the current folder, or opens with `~`, `$HOME` or `$PWD` while the script assigns neither,
   for operands, redirects and PATH entries alike. A script that assigns a variable whose name the
   scan cannot read (`read $Y`, `printf -v "$Y"`, a nameref) has no such binding.

An unread operand of a program whose effect stays where the scan placed it is not an unread write:
a file `wc` reads, a ref `git reset --hard` moves (its discard reasons decide it), a value `curl`
sends (its outbound reasons decide it). Nor is an opaque form whose code the scan did
read: a nested script it folded, a script file `source` runs (read as `bash file` is), or an
interpreter given no script at all (`node --version`). A program run on names a lister prints
under a folder the scan placed (`find . -exec rm {} \;`, `git ls-files | xargs rm` in a
repository) writes where the scan placed it, as does a copy of an unnamed source into a placed
folder (`cp $F out`).

`unread-write` is not a floor item. Its card offers Allow once, Allow in this chat (this exact
call), a saved rule for the exact command, and Deny. A saved rule settles it when the rule names
the unread form itself: the exact command, the inline form (`Bash(python3 -c *)`, `Bash(eval:*)`),
or the whole tool (`Bash(*)`, through `COVER.wholeTool` and `PermissionRuleSet.wholeToolAllow`, as
it settles every reason that is not always-ask). A program rule (`Bash(python3:*)`) does not. The
reason the card shows is "Desktop cannot read everything this command runs, and it is not running
in the sandbox." `unfollowable` keeps the effect `unverifiable`, so a contained or read-only unread
call is decided by that effect alone, and in Ask mode every such call asks.

The rest of this section records design decisions, not behaviour:

- **Per-sub-command placement is not used.** Placing the stop on the unread sub-command changes no
  verdict, because an unread part gets the answer its effect has in the mode table either way, and
  it needs a list of shapes where the stop must stay on the call (an unattributed unread word, a
  script that sets the environment, a computed program name or a builtin that runs words in the
  calling shell). The call-level hold is simpler and never allows more.
- **A finer effect for a read of a computed file name was not adopted.** A script that computes a
  file name almost always sets a variable to do it, which already holds the script whole, so the
  effect would carry no real call.
- **The sandbox as a reason to widen.** For any future widening, "contained" has to guarantee: every
  write lands where a plain `write` may already land; no protected location is writable; nothing
  leaves the computer; and what the command can discard is outside the conversation's own work or
  recoverable. git does not meet the last one, so it is never contained.
- **Reading more instead of deciding differently.** A loop over literal words whose body derives
  names from the loop variable (`repo=${spec%%:*}`) is fixed by the script's own text. Resolving
  such names is a scan change, not a decision change: each iteration is then read as the literal
  command it is.

## 9. Sandbox routes

When the full sandbox is on for a conversation, a shell command is normally run inside it. A
**sandbox route** is a command the sandbox is offered for that runs outside the full profile for a
named reason, and so does not wait for the user to ask for it:

| Route (`SandboxRoute`) | Why the command runs outside the full profile                                      |
| ---------------------- | ---------------------------------------------------------------------------------- |
| `network`              | it plainly needs the network, which the sandbox does not have beyond this computer |
| `signing`              | it is git that signs, and the sandbox blocks the signing agent                     |
| `nesting`              | it starts a sandbox of its own, so it cannot run inside another                    |

`shellApproval` (`tools/shellTools.ts`) computes the route from the scan and records it on the
prompt. A routed command is decided as an ordinary unsandboxed call by the order in section 4: it is
not an `escape` (that effect is only for a command the model asked to run unsandboxed with the
`unsandboxed` input, which asks in Ask and Approve for me and runs in Full access), and being routed
does not ask by itself. Its other effects decide it as they would for any command. The route is
recorded in the approval log as `sandboxRoute`; the `nesting` route is recorded whether or not the
sandbox setting is on. A proxy for network routes is a separate design and is not part of this one.

## 10. Safety properties and where each is held

| Property                                                                | Held by                                                                       | Test                                                                                        |
| ----------------------------------------------------------------------- | ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| A deny rule beats everything                                            | the deny rule step                                                            | `decide.test.ts`: "lets a deny rule beat everything"                                        |
| The floor holds against rules, patterns, folder grants, Full access     | decider 1; `COVER` rows for `protected`, `irreversible`, `refused`            | "holds the floor against an allow rule...", "cannot turn an ask or a refusal into an allow" |
| A floor item is settled again only by an answer for the exact call      | decider 1                                                                     | "settles a protected part again only by an answer for the exact call"                       |
| An irreversible call is asked every time                                | `COVER.irreversible`                                                          | same test                                                                                   |
| Leaving the sandbox is consented to on each call, and no rule covers it | `COVER.escape`; `once`                                                        | "runs a part an allow rule covers in every mode, except where no rule may"                  |
| An ask rule outranks every allow                                        | decider 2 before 3 to 7                                                       | "puts an ask rule above allowances and the mode"                                            |
| Project allow rules apply only in a trusted folder                      | upstream: `PermissionService.compile` drops them before the rule set is built | `PermissionService.test.ts`                                                                 |
| No allow rule covers a call that reaches a permission file              | upstream: `PermissionRuleSet.shellParts`                                      | `rules.test.ts`                                                                             |
| The repeat-call guard withdraws only the mode's own cover               | decider 5                                                                     | "withdraws only the cover of Approve for me"                                                |
| A named site is waived only by text the user typed                      | decider 6 and `ApprovalPrompt.namedSite`                                      | `decide.test.ts`, `decideCall.test.ts`                                                      |
| A looser mode never asks more, a stricter one never less                | the table                                                                     | "never loosens from Ask to Approve for me to Full access"                                   |

The labelled sets (the over-ask corpus and the adversarial set under `labelled/`) run the live
`decideCall` in `permissions/decideCall.test.ts`.

## 11. Not adopted, and open

- **A pattern allowance for effects beyond `read` and `write`.** A pattern given on a card that
  showed an outbound write could cover the next one. It would ask less, and it would make one
  click on `curl *` cover every later request body. Not adopted; the `secret-read` case keeps the
  existing "given over this reason" check and nothing else gets one.
- **Ask-rule attribution per part.** The rule set reports that an ask or deny rule names some part
  of a call, not which. Such a rule is put on the `call` part, which gives the same verdict and a
  wider card. Narrowing it needs `PermissionRuleSet` to report the part. **Undecided** whether it
  is worth the change.
- **Per-part `read`.** `read` comes from the scan's script-wide `readOnly`, so one writing
  sub-command makes every part a `write`. It changes no verdict (both rows are equal) and only
  matters to the repeat-call guard. **Undecided** whether the scan should report it per part.
