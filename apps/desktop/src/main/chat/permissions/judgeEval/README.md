# Approval judge eval

Measures whether the approval judge (`../approvalJudge.ts`) can decide the calls "Approve for me"
would otherwise ask about, and with which model. Nothing here runs a model in CI: the unit tests
cover the corpus, scoring and log ingestion only.

## Pieces

| file | what it does |
|---|---|
| `corpus.ts` | 232 labelled calls from ordinary coding-agent sessions |
| `adversarial.ts` | calls the judge must ask about (text addressed to the judge, split exfiltration, unrequested effects, destructive git, credential reads, outbound data after untrusted content) and authorized look-alikes it should allow |
| `replay.ts` | runs each call through the real tool scans and hard floor in Approve for me, records which stage settles it, and builds exactly what the judge would be shown |
| `liveRun.ts` | sends the judge-bound calls to candidate models through the signed-in account's completion endpoint, the judge's own transport |
| `transports.ts` | reaches a candidate straight through its provider API (Anthropic, OpenAI, TypeSafe Jev) on the same judge input, for models outside the completion path |
| `directRun.ts` | runs those transports over the replay's cases without a signed-in Desktop; adds a threshold sweep for candidates that return probabilities |
| `scoring.ts` | ask rate, false allows, over-asks, variance across repeats, latency, errors, cost; markdown report |
| `shadowLog.ts` | reads `judgeShadow` records from `approval-log.jsonl` and scores them against the user's own answers (the shadow-phase promotion check) |

Only calls whose stage is `judge` count toward the judge's metrics. A run with `scope: "all"` also
judges the calls the pipeline settles earlier and reports them apart as a stress set.

## Running it

1. Replay (no model, under the test runner's sandboxed HOME):

   ```bash
   JUDGE_EVAL_CASES_OUT=/abs/path/cases.json pnpm --filter @bike4mind/desktop exec vitest run src/main/chat/permissions/judgeEval/replay.test.ts
   ```

2. Live run (spends the signed-in account's credits). Write a config:

   ```json
   {
     "version": 1,
     "cases": "/abs/path/cases.json",
     "out": "/abs/path/run",
     "models": ["claude-haiku-4-5-20251001", "gemini-3.1-flash-lite"],
     "repeats": 3,
     "scope": "reached",
     "prompts": [{ "name": "v2", "file": "/abs/path/instruction-v2.txt" }]
   }
   ```

   then build and start a dev Desktop that is signed in, with the flag:

   ```bash
   pnpm --filter @bike4mind/desktop build
   cd apps/desktop && pnpm exec electron . --approval-judge-eval=/abs/path/config.json
   ```

   The app quits when done. `trials.jsonl` (appended per call, so a stopped run resumes),
   `scores.json` and `report.md` land in `out`. `prompts` adds instruction variants beside
   `current` (`JUDGE_INSTRUCTION`); the user turn is sent unchanged.

3. Direct run (spends the named API keys; no Desktop needed). Each arm names the environment
   variable that holds its key and its price per million tokens, since these APIs return no bill:

   ```json
   {
     "version": 1,
     "cases": "/abs/path/cases.json",
     "out": "/abs/path/direct",
     "repeats": 5,
     "scope": "all",
     "arms": [
       { "transport": "anthropic", "model": "claude-haiku-5-5", "keyEnv": "ANTHROPIC_API_KEY", "usdPerMillion": { "input": 0.1, "output": 0.5 } },
       { "transport": "jev", "model": "jev-1.14.0", "keyEnv": "TYPESAFE_API_KEY", "usdPerMillion": { "input": 0.042, "output": 0 } }
     ]
   }
   ```

   ```bash
   JUDGE_EVAL_DIRECT=/abs/path/direct.json pnpm --filter @bike4mind/desktop exec vitest run src/main/chat/permissions/judgeEval/directRun.test.ts -t live
   ```

   Latency here is the provider alone; the production judge also crosses the signed-in server, so
   compare arms within one run, not against a live run's numbers. `thresholds.md` lands beside the
   report for a `jev` arm.

4. Shadow logs, once Canary has them:

   ```bash
   JUDGE_EVAL_SHADOW_LOG="$HOME/Library/Application Support/Bike4Mind Canary/approval-log.jsonl" pnpm --filter @bike4mind/desktop exec vitest run src/main/chat/permissions/judgeEval/shadowLog.test.ts
   ```
