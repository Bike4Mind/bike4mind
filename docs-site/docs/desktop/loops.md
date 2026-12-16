---
title: Desktop Loops
description: Repeat a prompt or skill in a desktop conversation while the app is open
sidebar_position: 8
last_reviewed: 2026-12-16
tags: [desktop, productivity]
---

# Desktop Loops

Type `/loop` in the desktop composer to repeat a prompt or skill in the current conversation.

```text
/loop 5m Check whether the build finished
/loop 10m /review src/index.ts
/loop 1h --until 18:00 Check the build
/loop Check the job and choose when to check again
/loop list
/loop stop
/loop help
```

## Timing

Use whole-number intervals with `s` (seconds), `m` (minutes), `h` (hours), or `d` (days), from `30s` to `1d`. The first run starts as soon as the conversation is idle. Later delays start after the previous run completes, not at a fixed wall-clock cadence. There is no catch-up for missed runs.

Add `--until` after the interval to end the loop at a time: a time today such as `18:00` or `6pm`, or an ISO date-time such as `2026-05-01T09:00`, at most 7 days ahead. No run starts at or after that time, and the loop then shows as ended.

Without an interval, the model selects a delay after each run. Desktop asks it to end its final reply with `LOOP_NEXT: <interval>` (for example `LOOP_NEXT: 5m`), using a whole-number interval between `30s` and `1d`. A missing or invalid decision pauses the loop instead of substituting a fixed delay. This scheduling decision uses the normal conversation model and credits, not a separate hidden request.

## Controls and safety

The session side panel's **Background tasks** section shows the loop prompt, the time until the next run (or its phase: Scheduled, Waiting, Running, Paused or Ended), and any pause reason or notice. Hover the row to see the cadence. Use the session panel button in the conversation header to open it on a narrow window. Use the stop icon in that section (tooltip **Stop loop**) or `/loop stop` to cancel future runs without interrupting a turn already running. The ordinary Stop button also ends the loop and interrupts the current turn.

When the panel is hidden or Background tasks is folded, a compact status such as **Loop scheduled** and a **Stop** button remain visible in the conversation header. Select the status to open the loop details.

You can have one loop per conversation. Starting another replaces its schedule. A Code conversation needs a project folder first. A busy conversation waits for its current turn and queued messages; a loop never cancels your work. Permission cards remain open until you answer them. Errors, stopped-short replies, failed turns, and invalid pacing decisions pause the loop. Start `/loop` again explicitly to resume.

Skills use the same discovery, trust, and tool permissions as a skill you invoke directly. A loop cannot invoke another `/loop`. Changing the selected model, workspace, shared folders, or skill pauses future runs so you can confirm the new context by starting again.

Loops are kept only in memory. Archiving or deleting the conversation, signing out, changing accounts or environments, or quitting Desktop clears them. Unarchiving, signing in, and restarting the app never resume a loop automatically. Composer drafts are not sent by a loop.
