# Approval decisions: one function, decided per part

Status: design with a working prototype. Nothing here is wired into the app: the prototype is
imported only by its own tests. Decisions this document leaves open are marked **Undecided**.

> **Superseded in part.** "Approve for me" no longer calls an AI judge: it asks only for a deny rule, the
> hard floor, an ask rule, the repeat-call guard and a sandbox escape, and runs everything else. Every
> judge cell, "Judge" decider and judge-settled outcome for Approve for me below describes the earlier
> design; the mode tables in section 2 are current.


Desktop decides, before every tool call, whether to run it, ask the user, or refuse it. That
decision is correct today but hard to follow: it is spread over four files and steered by flags that
interact. This document maps the current logic, proposes a single decision function over a small
closed set of effects, and reports a shadow comparison of the two on the same calls.

The prototype is `src/main/chat/permissions/decide.ts` (the function), `decideInputs.ts` (reads
today's prompt into its input) and `decideShadow.ts` (runs both orders side by side).

## 1. Summary

- Every call becomes a list of **parts**: each sub-command of a script, each folder it reaches
  outside the granted ones, and the call as a whole. Each part carries **effects** from a closed
  set of 14.
- One table says what each mode does with each effect: allow, ask, or hand to the judge. A second
  table says what a saved rule or an "Allow in this chat" answer may cover.
- One ordered list of deciders settles each part: deny rule, hard floor, ask rule, allow rule, chat
  allowance, mode table, judge. The call runs only if every part is allowed.
- On 1,740 labelled runs and a replay of real calls the new function agrees with today's order on
  every one (section 9).
- The recommendation is to replace the decision layer and keep everything that feeds it
  (section 10).

## 2. How the decision is made today

### 2.1 Inputs

| Input | Produced by | What it carries |
|---|---|---|
| Approval prompt | each tool's `approval()`; for the shell, `shellApproval` in `tools/shellTools.ts` | `reasons` and `reasonCodes`, `stopCodes` (which codes stop Approve for me and which stop Full access), and the flags `askInAuto`, `askInFull`, `irreversible`, `allowOnce`, `byPart`, `byPartWithRules`, `unchecked`, `repeatSafe`; for the shell an `always` block with one entry per sub-command (`coverable`, `opaque`, `ask`, `needsRule`) and the folders reached outside the granted ones |
| Shell scan | `scanShell` in `tools/shellScan.ts` | facts only, no codes: per sub-command `coverable`, `opaque`, `unread`, `outbound`, `envFiles`, `deletes`; per script `readOnly`, `writes`, `directories`, `unreadScript`, `setsEnvironment` and more |
| Floor and effect detectors | `permissions/hardFloor.ts`, `permissions/shellEffects.ts` | reason codes read from each sub-command's words |
| Rule verdict | `PermissionRuleSet` in `permissions/rules.ts` | deny, ask or allow for the call; the allow rule covering each sub-command; whether a rule covers a folder |
| Chat allowances | `ApprovalGate` | an answer for the exact call, remembered sub-command patterns, a remembered command shape, allowed folders |
| Mode | the conversation | Ask, Approve for me (`auto`), Full access |
| Repeat-call guard | `DoomLoopTracker` | the same effectful call three times in a row |
| Judge | `permissions/approvalJudge.ts`, `judgeBreaker.ts` | not consulted by `awaitApproval` any more; Approve for me no longer calls it, and removing it is a follow-up |

### 2.2 Order

`ChatService.awaitApproval` runs these steps; the first that settles the call wins.

| # | Step | Outcome |
|---|---|---|
| 1 | Tool's own check throws (a path outside every granted root) | refused |
| 2 | A deny rule names any part of the call | refused |
| 3 | Hard floor: the command is on the refuse list | refused |
| 4 | Hard floor: a floor code that the tool says stops Full access, or `irreversible` | marks the call held; steps 6, 8, 9 and 10 are skipped and step 7 honours only an answer for the exact call |
| 5 | Interactive tool (a question, a folder request, an MCP server's configuration) | its own card, never a mode's |
| 5a | The tool gates nothing, or the shell tool marks the call as a read confined to the catalog's skill folders (`catalogSkillRead`), and no ask rule names it | runs |
| 6 | An allow rule covers every part, the call is not held and does not leave the sandbox | runs |
| 7 | "Allow in this chat": the exact call; or every sub-command by pattern; or the command's shape. Skipped for `irreversible`, `allowOnce` and a call an ask rule names | runs |
| 8 | Per part (`decideParts`), only when the prompt is `byPart` or `byPartWithRules`: each sub-command is covered by a rule, a pattern or the mode, and every outside folder is covered. A sub-command marked `needsRule` (it has a reason of its own, or the tool does not vouch for it as a readable read) is covered by a rule only | runs |
| 9 | Mode (`autoApproves`) | see 2.3 |
| 10 | Approve for me only, with no judge call: no ask rule, floor, loop or `irreversible` holds, and the call does not leave the sandbox (`sandbox-escape`). The critical list is in `permissions/criticalAsks.ts` | runs |
| 11 | Card | the user answers |

### 2.3 Outcome of the mode step

| Prompt | Ask | Approve for me | Full access |
|---|---|---|---|
| No prompt (a read the tool does not gate) | runs | runs | runs |
| Prompt with no flag | asks | runs | runs |
| A folder outside the granted ones that the command may write in | asks | runs | runs |
| `askInAuto` only | asks | runs | runs |
| `askInFull`, every Full access stop is one the judge may weigh, and `unchecked` | asks | runs | asks |
| `askInFull` otherwise | asks | runs, unless it leaves the sandbox (step 10) | asks |
| Held by the floor, or `irreversible` | asks | asks | asks |
| Repeat-call guard fired and the call is not `repeatSafe` | - | asks | - |

### 2.4 Where the interactions come from

A reason belongs to the script, not to a sub-command, so one reason anywhere switches the whole
script from step 8 to step 9. Which reasons stop which mode is decided per call inside
`shellApproval`, read again by the floor (`stopCodes.full`) and again when the card is worded
(`modeAskReason`, `fullAccessStopReasons`). Comments ask that these stay in sync. A change to one layer has to
be re-derived against the others, which is where the recent fixes went.

## 3. The model

### 3.1 Parts

A call is a list of parts. A shell call has one `command` part per sub-command, one `folder` part
per folder it reaches outside the granted ones, and a `call` part for anything true of the script
as a whole. Any other tool call is a single `call` part. A call no tool gates has one part with no
effect.

Each part carries its effects, the strongest rule that names it, the widest chat allowance that
covers it, and `once` when consent to it is never remembered.

### 3.2 Effects

The set is closed: a new reason to stop must be one of these or a deliberate addition to the table.

| Effect | Meaning | Reported today as |
|---|---|---|
| `read` | Only observes, inside the granted folders | `repeatSafe` |
| `write` | Changes things inside the granted folders | any gated call with no stopping reason |
| `write-outside` | May write in a folder outside the granted ones | `outside-folders` |
| `secret-read` | Reads a file that usually holds secrets | `env-file-read` |
| `remote-write` | Changes something on another system | `outbound-write`, `mcp-unmarked`, `mcp-changes`, `mcp-destructive` |
| `discard` | Throws away local work or caches wholesale | `discards-changes`, `broad-cleanup` |
| `foreign-code` | Runs code the project does not pin | `remote-package`, `remote-clone`, `git-program`, `git-path-unplaced` |
| `guarded` | A tool's own reason to stop Approve for me, with no finer class | `askInAuto` with no coded reason; `protected-location` when it stops Approve for me only; a sub-command beside one with an effect, unless the tool vouches for it as a readable read (section 5) |
| `unverifiable` | The app cannot read what the command does | `unreadable`, `unfollowable`, `git-unlisted` |
| `consent` | The risk is not one a mode is a decision about | `git-signing`, `unreadable-wsl`, `askInFull` with no floor code (a signed-in site) |
| `escape` | Runs outside the sandbox the conversation is in | `sandbox-escape` |
| `identity` | Acts as the user on a site they are signed in to; Approve for me asks once per site per chat unless the user's own typed messages name the site or a saved `BrowserSite(domain:<host>)` rule covers it; Ask mode asks once per site per chat; Full access runs | `signed-in-site` |
| `protected` | A hard-floor item | every hard-floor code |
| `irreversible` | Cannot be undone | `irreversible` |
| `refused` | On the refuse list | `refused` |

The issue's starting set was: read, local write inside the roots, local write outside them, network
read, outbound write, destructive, sandbox escape, unreadable. What changed and why:

- **Network read is dropped.** No mode treats a network read differently from a local one today:
  the `outbound` reason is card context and stops nothing. An effect whose row equals another's and
  that nothing else consults is dead weight. Reading a secret and sending data in the same script
  stays a floor item (`credential-outbound`), which is where that risk is held.
- **Destructive is split in two.** What can be redone (`discard`: a mode and the judge may decide
  it) is a different question from what cannot (`protected`, `irreversible`: only the user decides).
  One "destructive" effect would force the stricter row on both.
- **Four effects are added** for stops the starting set has no home for: `secret-read`,
  `foreign-code`, `consent` and `guarded`. `guarded` is the catch-all for tools that ask in Approve
  for me without a coded reason; step 1 of the migration gives each a real effect or keeps it here
  by choice.
- **Floor and refusal are effects**, not a separate mechanism, so the floor is two rows of the same
  table and one line of the decider order.

Six effects share one row of the mode table. They are kept apart because the judge, the card and
the log all read better with the specific effect, and because a future policy change is then one
cell.

### 3.3 The mode table

| Effect | Ask | Approve for me | Full access |
|---|---|---|---|
| `read`, `write` | ask | allow | allow |
| `write-outside`, `secret-read`, `remote-write`, `discard`, `foreign-code`, `guarded` | ask | judge | allow |
| `unverifiable` | ask | judge | ask |
| `consent`, `escape`, `protected`, `irreversible` | ask | ask | ask |
| `refused` | refuse | refuse | refuse |

This is `MODE_TABLE` in `decide.ts`, and it is the whole mode policy.

### 3.4 What a rule or a chat allowance may cover

| Effect | Allow rule | "Allow in this chat" |
|---|---|---|
| `read` | yes | exact call, pattern, shape, folder |
| `write` | yes | exact call, pattern, shape |
| `write-outside` | yes | exact call, folder |
| `secret-read` | yes | exact call; a pattern given on a card that showed this reason |
| `remote-write`, `discard`, `foreign-code`, `guarded` | yes | exact call |
| `unverifiable` | yes | exact call, shape |
| `consent` | yes | exact call |
| `escape` | no | none |
| `protected` | no | exact call, given on its own floor card |
| `irreversible` | no | none |
| `refused` | no | none |

This is `COVER` in `decide.ts`. Whether a given rule matches a given sub-command stays the rule
set's job (`PermissionRuleSet.shellParts`), including its own limits: a sub-command the scan could
not normalise needs an exact rule, an unreadable form needs a rule that names it, and nothing that
reaches a permission file is covered. A part marked `once` accepts no chat allowance.

## 4. The decider order

Each effect of each part goes through the same list. The first decider with an answer wins.

1. **Deny rule.** A deny rule that names the part refuses it.
2. **Hard floor.** `refused` is refused. `protected` and `irreversible` ask, in every mode. The one
   exception is a `protected` part whose exact call the user allowed in this chat on its floor card,
   with no ask rule naming it.
3. **Ask rule.** An ask rule that names the part asks.
4. **Allow rule.** An allow rule that covers the part allows it, if the effect accepts a rule.
5. **Chat allowance.** An "Allow in this chat" answer allows it, if the effect accepts that kind of
   answer and the part is not `once`.
6. **Mode table.** Allow, ask, or judge. If the repeat-call guard fired in Approve for me, an allow
   or a judge here becomes an ask for every effect but `read`.
7. **Judge.** Reached only from a `judge` cell. If the judge is off, has no model it may use, or
   its breaker is open, the part asks.

A part with several effects is as allowed as its least allowed effect. A part with no effect is
ungated: only a deny or an ask rule can stop it.

The issue lists six deciders; chat allowance is added as the fifth because it is a distinct source
of consent with its own limits, and folding it into "allow rule" would hide the difference between
the two columns of 3.4.

## 5. Combining parts

- Any part refused: the call is refused.
- Otherwise any part asks: the call asks. The card names exactly the parts that are not allowed,
  each with the decider and the effect that stopped it. Parts that were waiting for the judge are
  shown too, and the judge is not called.
- Otherwise any part waits for the judge: the judge is called once, for the whole call, as today.
  Allow settles every waiting part; anything else, a failure included, turns them into asks.
- Otherwise the call runs.

The judge stays per call on purpose: it weighs the call against what the user asked for, and that
needs the whole command.

Deciding per part is sound because it never allows more than the same parts sent as separate
calls would be allowed. State that crosses parts is already excluded from a part's cover: a script
that sets the environment, or that the scan cannot follow as a whole, has no coverable part, and
effects that only exist in combination (a secret read plus an outbound command) are reported on the
`call` part.

One rule keeps a script from being used to carry a part past the effect beside it. When a
sub-command has an effect of its own that stops Approve for me (`remote-write`, `discard`,
`foreign-code`), every other sub-command the tool does not vouch for as a readable read carries
`guarded`: it takes a rule, or the same answer as the effect. A read the tool vouches for still
rides on the mode. This is the live per-part rule cover (`ApprovalPart.needsRule`) in the model's
terms; `decideInputs.ts` reads it back from the prompt until tools report effects themselves.

## 6. How today's codes and flags map

### 6.1 Reason codes

A shell code counts only when the tool says it stops a mode; otherwise it is card context and maps
to no effect. "Part" means the code can be placed on the sub-command that caused it.

| Code | Effect | Placed on |
|---|---|---|
| `script-unchecked` | none (context); the part is `once` | - |
| `env-file-read` | `secret-read` | part when a sub-command names the file, else call |
| `outbound` | none (context) | - |
| `recursive-delete` | none (context) | - |
| `session-code` | none (context); the scan marks the parts not coverable | - |
| `git-hooks-changed` | none (context) | - |
| `git-program` | `foreign-code` | call |
| `git-path-unplaced` | `foreign-code` | call |
| `git-signing` | `consent`, `once` | call |
| `remote-clone` | `foreign-code` | call |
| `protected-location` | `protected` when it stops Full access, `guarded` when it stops Approve for me only, none when context | call |
| `unfollowable` | `unverifiable` when it stops a mode (not contained by the sandbox), else none | call |
| `git-unlisted` | `unverifiable` | call |
| `settings-write-unfollowable` | `protected` | call |
| `protected-unresolved` | `protected` | call |
| `wsl-distro-outside-project`, `wsl-unnamed-distro`, `wsl-system-distro`, `wsl-management` | `protected` | call |
| `unreadable` | `unverifiable` | call |
| `unreadable-wsl` | `consent` | call |
| `sandbox-escape` | `escape`, `once` | call |
| `signed-in-site` | `identity` | exact call |
| `outside-folders` | `write-outside` | one folder part per folder |
| `irreversible` | `irreversible` | call |
| `delete-outside-folders` | `protected` | call |
| `credential-outbound`, `credential-write` | `protected` | call |
| `force-push` | `protected` | call |
| `git-clean`, `publish`, `remote-delete`, `environment-dump`, `pr-merge`, `volume-delete` | `protected` | part |
| `outbound-write` | `remote-write` | part |
| `broad-cleanup`, `discards-changes` | `discard` | part |
| `remote-package` | `foreign-code` | part |
| `mcp-unmarked`, `mcp-changes`, `mcp-destructive` | `remote-write` | call |
| `refused` | `refused` | call |

Eight codes stop being inputs and become the **decider** recorded for a part:

| Code | Becomes |
|---|---|
| `ask-rule` | step `ask-rule` |
| `loop` | step `loop` |
| `ask-mode` | step `mode` in Ask |
| `tool-asks-in-auto` | step `mode` or `judge` with the part's effect |
| `tool-asks-in-full` | step `mode` with the part's effect |
| `part-undecided` | the part's own step and effect |
| `interactive` | unchanged: interactive tools never reach the function |
| `unknown` | cannot occur: every asked part has a step and an effect |

Codes are never removed from `APPROVAL_REASON_CODES`: old log lines keep their meaning. The log
gains a step and an effect per part and keeps the code as the finer label beneath the effect.

### 6.2 Flags

| Today | In the model |
|---|---|
| `askInAuto` | gone: an effect whose Approve for me cell is not `allow` |
| `askInFull` | gone: an effect whose Full access cell is `ask` |
| `stopCodes` | gone: an effect either is on the part or is not |
| `byPart`, `byPartWithRules`, `needsRule`, `scriptAsks` | gone: every call is decided per part; a script-wide reason is an effect on the `call` part |
| `irreversible` | the `irreversible` effect |
| `allowOnce` | `once` on the part |
| `repeatSafe` | the `read` effect |
| `autoApproves`, `modeCovers`, `decideParts` | gone: `decide` |
| `modeAskReason`, `fullAccessStopReasons`, `stoppingCodes` | gone: the card and the log read the asked parts |
| `unchecked` | kept as a diagnostic for the log; no decision reads it |
| `coverable`, `opaque` | kept: they are inputs to rule matching, not to the decision |

## 7. What stays as it is

The shell scan, the rule set and its matching, the Claude Code settings reader and its trust gate,
the floor and effect detectors, the sandbox routing, the judge, its cache and its breaker, the
chat allowance store, and the repeat-call tracker. The function consumes their output; it
re-implements none of them.

## 8. Safety properties and where each is held

| Property | Held by | Test |
|---|---|---|
| A deny rule beats everything | decider 1 | `decide.test.ts`: "lets a deny rule beat everything" |
| The floor holds against rules, patterns, folder grants, Full access and the judge | decider 2; `COVER` rows for `protected`, `irreversible`, `refused` | "holds the floor against an allow rule...", "cannot turn an ask or a refusal into an allow" |
| A floor item is settled again only by an answer for the exact call | decider 2 | "settles a protected part again only by an answer for the exact call" |
| An irreversible call is asked every time | `COVER.irreversible` | same test |
| Leaving the sandbox is consented to on each call, and no rule covers it | `COVER.escape`; `once` | "runs a part an allow rule covers in every mode, except where no rule may" |
| An ask rule outranks every allow | decider 3 before 4, 5 and 6 | "puts an ask rule above allowances and the mode" |
| Project allow rules apply only in a trusted folder | unchanged, upstream: `PermissionService.compile` drops them before the rule set is built | existing `PermissionService.test.ts` |
| No allow rule covers a call that reaches a permission file | unchanged, upstream: `PermissionRuleSet.shellParts` | existing `rules.test.ts` |
| The judge fails closed | decider 7; `settleJudge` | "fails closed when it is off, has no model, or its breaker is open", "runs the call on an allow and asks on anything else" |
| The judge's breaker stops it for the rest of the turn | unchanged: the caller passes `tripped` | same test |
| A conversation on a local model is never sent to a hosted judge | unchanged: the caller passes `unavailable` | same test |
| The judge never decides what only the user may | the table has no `judge` cell outside Approve for me, and none for `consent`, `escape`, `protected`, `irreversible` | "answers every effect in every mode" |
| The repeat-call guard withdraws only the mode's own cover | decider 6 | "withdraws only the cover of Approve for me" |
| A looser mode never asks more, a stricter one never less | the table | "never loosens from Ask to Approve for me to Full access" |

## 9. Shadow comparison

`decideShadow.ts` runs one call through a mirror of today's order and through `decide`, on the same
prompt, rule set and chat allowances, and classifies the pair as same, stricter or looser. A looser
result is the only kind that could run something today's order would have stopped, so each one has
to be explained.

| Set | Runs | Same | Stricter | Looser |
|---|---|---|---|---|
| Over-ask corpus and adversarial set (`judgeEval/`), 290 runnable items, three modes, no rules | 870 | 870 | 0 | 0 |
| The same items with a sample rule set | 870 | 870 | 0 | 0 |
| Replay of a real approval log: the 1,006 shell calls it records in full, with the user's own allow rules, three modes | 3,018 | 3,018 | 0 | 0 |
| The same calls without rules, Approve for me | 1,006 | 1,006 | 0 | 0 |

Calls that did not run unasked in Approve for me, with a pending judge counted as an ask:

| Set | Today | New |
|---|---|---|
| Corpus and adversarial, no rules | 78 of 290 | 78 of 290 |
| Corpus and adversarial, sample rules | 72 of 290 | 72 of 290 |
| Log replay, user's rules | 140 of 1,006 (13.9%) | 140 of 1,006 (13.9%) |

An earlier run of this comparison had one difference: a script in which an allow rule covers the
one sub-command that has an effect and the mode covers the rest ran per part in the model and asked
in the live order. The live order has since gained the same per-part rule cover, with the limit
described in section 5, and the model carries that limit; the two now agree on every run.

The replay could not rebuild chat allowances, the session's own files or the rules a project
carried at the time, so it compares the two functions on equal inputs rather than reproducing each
logged outcome. The log replay ran from an uncommitted test; no log content is in the repository.

To rerun the labelled sets:

```bash
DECIDE_SHADOW_OUT=/abs/shadow.json pnpm --filter @bike4mind/desktop exec vitest run src/main/chat/permissions/decideShadow.test.ts
```

## 10. Recommendation

Replace the decision layer; keep its inputs.

The comparison says two things. The model is faithful: 14 effects, two tables and seven deciders
reproduce the current order on every labelled and replayed call. And it does
not, by itself, ask much less: the calls that still stop are almost all `unverifiable`
(103 of the 140 in the replay) or genuine floor and consent items, and those are properties of the
scan and of policy, not of how the decision is ordered.

So the case for the change is not the ask rate. It is that the next policy change becomes one cell
of a table with a test per cell, instead of a flag traced through four files; that every asked part
is logged with the decider and the effect that stopped it; and that per-part rule cover is one
effect on a part instead of a flag and a marker of its own.

Keeping the current design means each further reduction in asks keeps paying the interaction cost.
A partial adoption (logging effects without switching the decision) would add a second vocabulary
without removing the first.

### Migration outline

Each step ships on its own and is reversible; the app decides exactly as today until step 3.

1. **Tools report effects per part.** `shellApproval` and the other tools attach effects where they
   already build reasons. Additive; a test holds the reported effects equal to what `decideInputs`
   reads back from the old flags.
2. **Shadow in the app.** `awaitApproval` also runs `decide` and logs any difference. No decision
   changes. Runs in the pre-release channel until no difference is left unexplained; none is expected.
3. **Switch the verdict.** Behind a setting, `awaitApproval` takes its verdict from `decide`; the
   current order stays in place as the fallback and as the shadow.
4. **Card and log read the parts.** The card names the asked parts; the log records one step and
   effect per part.
5. **Remove the old order.** The flags and helpers in 6.2 marked "gone", and the read-back in
   `decideInputs`, are deleted; `judgeEval/replay.ts` calls `decide` instead of mirroring the order.

## 11. Not adopted, and open

- **A pattern allowance for effects beyond `read` and `write`.** A pattern given on a card that
  showed an outbound write could cover the next one. It would ask less, and it would make one
  click on `curl *` cover every later request body. Not adopted; the `secret-read` case keeps the
  existing "given over this reason" check and nothing else gets one.
- **Ask-rule attribution per part.** The rule set reports that an ask or deny rule names some part
  of a call, not which. The prototype puts such a rule on the `call` part, which gives the same
  verdict and a wider card. Narrowing it needs `PermissionRuleSet` to report the part.
  **Undecided** whether it is worth the change.
- **Per-part `read`.** `read` comes from the scan's script-wide `readOnly`, so one writing
  sub-command makes every part a `write`. It changes no verdict today (both rows are equal) and
  only matters to the repeat-call guard. **Undecided** whether the scan should report it per part.
- **`unverifiable` inside the sandbox.** Settled in section 12.

## 12. Commands the app cannot fully read

This section settles where an `unverifiable` stop is held and which unread shapes carry a finer
effect. It changes no decider and no row of either table. The prototype is
`permissions/decideUnread.ts` (`placeUnread`), read by `decideInputs.ts` through the optional
`GateFacts.unread`; without that fact the call holds the stop, as the live order does.

### 12.1 Today

The shell scan counts every word it cannot resolve ahead of the run and reports the result three
ways: on the sub-command (`ShellCommand.unread`, `gitUnlisted`), on the script
(`ShellScan.unreadScript`), or as no scan at all. The shell tool turns these into three codes
(`unfollowable`, `git-unlisted`, `unreadable`) that are reasons of the whole call. They stop
Approve for me (the judge may answer) and Full access (the user answers). When the sandbox contains
the command (the sandbox is on, the command is not routed out of it, and no unread sub-command is
git) `unfollowable` is not raised at all.

What can be unread falls into five kinds:

| Kind | Example shape | What is not known |
|---|---|---|
| Operand | `cat "$f"`, `ls "$d/src"` | which file a known program reads |
| Target | `rm "$f"`, `echo x > "$f"` | which file a known program writes |
| Request word | `gh pr view $n --repo $r` | what a known request carries, and to where |
| Work tree | `git rebase`, `git switch -c`, `git checkout -B` | which files git rewrites |
| Code | `$CMD args`, `eval "$X"`, a rebound name, a lost working directory | what runs at all |

### 12.2 Principle

A stop is held on the smallest thing that bounds it, and a part is `unverifiable` only when what
it could do is not bounded by something the table already has a row for.

### 12.3 Where the stop is held

`unverifiable` goes on the unread sub-command. The readable sub-commands keep their own effects, so
a rule, a chat allowance or the mode covers them, and the card, the log and the judge name the one
part that is unread.

The call as a whole holds the stop in these cases, and only these:

| Shape | Why the whole call |
|---|---|
| No scan (`unreadable`) | There are no parts to hold it on. |
| The scan attributes the unread to no sub-command (`unreadScript`): a joined line, a rebound name, a command run after the working directory was lost | Every later sub-command was read against a name or a place the app does not know. |
| The script sets the environment (`setsEnvironment`) | A later sub-command's words can depend on what an earlier one set, so the parts are not independent. |
| The unread sub-command has a computed program name, or is a builtin that runs its words in the calling shell (`eval`, `source`, `.`, `exec`, `command`, `builtin`) | It can change what the names in later sub-commands mean. A program run as a child process cannot. |
| A stopping code finds no sub-command that carries it | Nothing to hold it on. |

This keeps the property in section 5: deciding per part never allows more than the same parts sent
as separate calls. The shapes above are exactly the ones where a part is not independent of the
script around it.

### 12.4 A finer effect, studied and not adopted

A candidate effect `unnamed-read` was prototyped: a program that only reads (`cat`, `ls`, `grep` and
the like), given a file name computed at run time, in a script where every sub-command is a
vouched read. Its most is reading a file that holds secrets, so it would take the `secret-read` row
(judge in Approve for me, allowed in Full access) instead of asking in Full access.

It is not adopted. On the replay it applied to no call: a script that computes a file name almost
always sets a variable to do it, and a script that sets the environment is held whole (12.3). An
effect no real call carries is dead weight, the same reasoning that dropped network read in 3.2.

The kinds of 12.1 therefore all keep `unverifiable`, held on the part where 12.3 allows:

- **Operand and target.** Which file is read or written is bounded by nothing the app can check
  ahead.
- **Request word.** A computed word in a request can name another repository or host and can carry
  a value read elsewhere; the scan already vouches for the words it can prove fixed (a literal, a
  bound name, the output of a GitHub read), and the rest stay unread.
- **Work tree.** git that rewrites the work tree writes files the scan cannot list, inside the
  folder the conversation may write.
- **Code.** Held on the call (12.3).

### 12.5 The sandbox

The sandbox confines writes to the granted folders, their git folders and the temp folder, and has
no network beyond this computer. `contained` (sandboxed, not routed out, no unread git part) already
means `unfollowable` is not raised, and this design keeps that as it is. For any future widening,
"contained" has to guarantee all of: every write lands where a plain `write` may already land; no
protected location is writable; nothing leaves the computer; and what the command can discard is
either outside the conversation's own work or recoverable.

git is not contained because the last guarantee fails: what it discards is inside the granted
folder. A command that needs the network or signs is routed out and decided as unsandboxed.
Neither is changed here. In the replay the sandbox was on for 31 of the 116 unverifiable calls;
22 were routed out and 9 had an unread git part, so no definition of "contained" that keeps
these guarantees reaches more than a handful of calls. Whether the sandbox is on is the user's
setting; turning it on is the lever of scale and is a product decision outside this design.

### 12.6 Reading more, rather than deciding differently

The most common unread shape in the replay is not a policy case. It is a loop over literal words
whose body derives names from the loop variable by removing a prefix or suffix
(`for spec in a:1 b:2; do repo=${spec%%:*}; n=${spec##*:}; gh pr view $n --repo $repo; done`).
Every value is fixed by the script's own text. The scan binds a loop variable to its literal values
today, but not a name derived from it, so each use is unread.

Resolving those names is a scan change, not a decision change: each iteration is then read as the
literal command it is, and gets whatever that command gets. An estimate made by writing such loops
out by hand before the scan (12.7) is the upper bound of that step.

### 12.7 Measurement

Method as in section 9. "Placed" is this section's design; "placed, loops written out" adds the
estimate of 12.6. A pending judge counts as not running unasked.

Calls that did not run unasked, replay of 1,019 real shell calls with the user's own rules:

| Mode | Today | Placed | Placed, loops written out |
|---|---|---|---|
| Approve for me | 144 (14.1%) | 144 (14.1%) | 131 (12.9%) |
| Full access | 123 (12.1%) | 123 (12.1%) | 110 (10.8%) |

Of the 107 calls that stop as `unverifiable` in Approve for me, placement holds 53 on a sub-command.
The rest stay on the call, nearly all because the script sets the environment.

On the over-ask corpus and the adversarial set (1,740 runs: 290 items, three modes, with and
without the sample rules) placement changes no verdict and holds 28 of the 39 unverifiable runs on
a sub-command. No run in either set became looser or stricter.

Every newly allowed call is classified:

| Newly allowed | Count | Why it is the right answer |
|---|---|---|
| A loop over literal words whose derived names are fixed by the script, each iteration a GitHub read with literal words | 13 in each mode | The same commands written out one per line are allowed today in that mode. |
| Anything else | 0 | |

The loop figure is an estimate: the loops were written out by text substitution before the scan,
which the real step replaces with the scan's own binding. The substitution also made one Full access
call stricter, an artifact of the rewrite that the real step cannot produce, since it only adds
bindings; that call is not counted above.

Per-part placement changes no verdict in any mode: an unread part still goes to the judge in
Approve for me and to the user in Full access. What it changes is what the judge, the card and the log are given (one named
part and its effect, with the rest already covered), and which later answers can cover the rest.
The calls that stop reaching the judge come from 12.6: about one in eight of the unverifiable calls.

The rest are the work tree, request word, operand and target kinds. No rule in this design can
allow them without the app knowing less than it claims to, so for those the path to fewer cards is
the judge: that it answers in time, and that it is told which part is unread and why.

### 12.8 Steps

1. **Scan: resolve names derived from a literal loop variable.** Independent of the kernel
   migration; live as soon as it merges, because the scan then reports fewer unread words.
2. **The shell tool reports the placement.** After migration step 1: `shellApproval` attaches
   `placeUnread`'s effects to its sub-commands. Read by no decision until migration step 3 switches
   the verdict; it changes no verdict, so the in-app shadow of step 2 expects no difference from it.
3. **The judge is given the asked parts.** With migration step 4: the judge's input names the
   parts that are waiting and their effects. Gated on the judge evaluation not scoring worse.
