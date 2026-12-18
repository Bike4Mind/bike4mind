---
title: Rapid Reply
description: Configure rapid reply mappings that provide instant AI acknowledgments while full responses are generated
sidebar_position: 18
last_reviewed: 2026-12-16
tags: [admin, rapid-reply, ai, automation]
---

# Rapid Reply

The Rapid reply tab manages a feature in which a fast "rapid" model sends a one-sentence acknowledgment of a user's message while the main model writes its answer. Open it from **Rapid reply** in the admin sidebar.

A delegated admin with `support:read` can open the tab and read the mappings and metrics. Changing a setting, creating, editing or deleting a mapping, and running a test need `settings:manage`; without it those controls show disabled. See [Delegated admin permissions](./delegated-permissions.md).

## When a rapid reply is sent

In a regular chat, the client requests a rapid reply for a message classified as complex or one sent with files from the workbench. The request produces a rapid reply when the **Rapid reply** switch on this tab is on and an enabled mapping exists for the main model the user picked. With the switch off, or no enabled mapping for that model, the chat answer arrives as usual with no acknowledgment. A message that the app sends with its own required tools or with extra hidden instructions gets no rapid reply either. A rapid reply is a metered model call: credits are reserved before it runs and settled after. If the credit check refuses it, the rapid reply is skipped and the chat answer is unaffected.

## Header

The page header shows the title **Rapid reply**, a one-line description and a help button.

## Views

The page has three views: **Models**, **Metrics** and **Test**.

Changes to the settings on any view are staged rather than saved at once. A bar at the bottom of the page shows the number of unsaved changes, with **Discard** and **Save (Cmd+S)**. Ctrl+S also saves.

## Models

### General

| Setting | Description |
|---------|-------------|
| **Rapid reply** | The on/off switch for the whole feature |
| **Transition mode** | What happens to the rapid reply when the main answer starts. `replace` (the default) clears the rapid reply and shows the main answer in its place. `append` keeps the rapid reply and adds the main answer after it. `enhance` is listed but cannot be selected |
| **Fallback behavior** | Shown read-only with the note "Fixed for now." |

### Model mappings

A mapping says which rapid model acknowledges messages sent to a main model. The section title shows the number of mappings. Each main model can have only one mapping: creating a second mapping for the same main model is refused.

| Column | Description |
|--------|-------------|
| **Main model** | The id of the model the user picked |
| **Rapid model** | The id of the fast model that sends the acknowledgment. A **Model unavailable** chip appears here when the mapped model can no longer run; see [When a mapped model becomes unavailable](#when-a-mapped-model-becomes-unavailable) |
| **Priority** | The mapping's priority number. Mappings are listed in ascending priority order |
| **Max tokens** | The max tokens value stored on the mapping |
| **Style** | The response style stored on the mapping |
| **Timeout (ms)** | The timeout value stored on the mapping |
| **Status** | Enabled or Disabled |

Click a row, or choose **Edit mapping** from the row's "..." menu, to edit it. The same menu has **Delete mapping**.

#### Creating and editing mappings

Click **New mapping** (or **Create mapping** when there are none yet) to open the **Create mapping** dialog. Editing opens the same form as **Edit mapping**.

- **Main model** -- Pick from the model list. Required.
- **Rapid model** -- Pick from models whose name contains "mini", "nano", "haiku", "flash", "small" or "fast". Required. Each option shows the model's average latency from the metrics, green when it is at or under the **Max acceptable latency (ms)** threshold and red when it is over, or **No data**.
- **System prompt** -- The instructions for the rapid model. A new mapping starts with a prompt that tells the model not to answer the question and to give a one-sentence acknowledgment that references the topic. Creating a mapping with an empty system prompt is refused.
- **Max tokens** -- Helper text "10 to 150." A new mapping starts at 100. The rapid reply is capped at 50 tokens whatever this value is.
- **Response style** -- `auto` (the default), `casual`, `professional` or `code`.
- **Timeout (ms)** -- Helper text "500 to 5000." A new mapping starts at 1500. Despite the rest of the helper text, the rapid model call is not stopped at this value: it sets the latency limit a test is checked against (see [Test results](#test-results)) and the latency savings recorded for each rapid reply.
- **Fallback priority** -- A number. A new mapping starts at 1.
- **Status** -- Enabled or Disabled. A new mapping starts enabled. A disabled mapping sends no rapid replies.

The ranges in the helper text are not checked when the mapping is saved.

Click **Create mapping** or **Save mapping** to save. If the save fails, the dialog shows "The mapping was not saved:" with the reason.

#### Deleting mappings

**Delete mapping** opens a confirmation dialog stating that the main model stops getting rapid replies from that rapid model, and that this cannot be undone. Click **Delete mapping** in the dialog to confirm.

#### When a mapped model becomes unavailable

A mapping stores a model id. A model can later be sunset or disabled, and the mapping keeps pointing at the same id.

Rapid Reply does not fail when that happens. It resolves the id in three steps:

1. If the id has a successor, the successor is used.
2. Otherwise the shared model fallback chain picks a reachable model. For the Bedrock-hosted Haiku ids, that chain starts with the Anthropic-direct Haiku model.
3. If nothing in the chain is reachable, the rapid reply is skipped for that request. The user's chat answer is unaffected either way; only the acknowledgment is lost.

The mappings table flags a rapid model id that cannot run, after following its successor, with a **Model unavailable** chip. Repoint the mapping at a current model to control which rapid model runs rather than leaving it to the fallback chain.

## Metrics

### Performance thresholds

| Threshold | Range | Default | Description |
|-----------|-------|---------|-------------|
| **Max acceptable latency (ms)** | 500 to 5000 | 2000 | A model whose average latency is above this is marked **Slow** |
| **Min success rate (%)** | 0 to 100 | 90 | A model whose success rate is below this is marked **Below target** |

Each threshold must be a whole number in its range; a value outside it blocks the save. The metrics and the rapid model latency chips use the values as typed, before you save.

### Metrics display

The metrics cover the last 30 days and reload every 30 seconds. With no rapid replies yet, the view shows "No rapid replies yet" and a **Review model mappings** button that opens the Models view.

The summary tiles show **Requests** (with the number of active mappings), **Success rate**, **Avg latency**, **Avg TTFVT** (time to first visible token) and **Avg TTFVT savings**. Below them, the **By model** table lists each main and rapid model pair with **Requests**, **Avg latency (ms)**, **Avg TTFVT (ms)**, **Avg TTFVT savings (ms)** and **Success rate**, fastest first.

## Test

### Running a test

1. **Main model** -- Pick the main model. The test runs through the mapping for this model.
2. **Test message** -- Type a message, or click a sample message:
   - "Hello, how are you?"
   - "Explain photosynthesis in simple terms"
   - "Write a short poem about technology"
   - "What is the capital of France?"
   - "Help me debug this code: ..." (a short JavaScript function)
3. Click **Run test**.

The test runs only when the **Rapid reply** switch is on and the main model has an enabled mapping; otherwise the result says why. It runs the rapid model in a temporary session and, if the rapid model replies, then runs the main model in the same session. The session is deleted afterwards. Both are metered model calls. You can run up to 5 tests a minute; if the request itself fails, for example over that limit, the form shows "The test did not run:" with the reason.

### Test results

- A summary message, then tiles for **Rapid reply latency**, **Rapid reply TTFVT** and **Response length** (characters).
- **Performance** -- **Latency limit**, **Latency check**, **Main model TTFVT**, **Tokens used** and **Estimated cost**, with a **Within limit** or **Over limit** chip when the rapid model replied. The latency limit is the lower of the mapping's timeout and the **Max acceptable latency (ms)** threshold. **Tokens used** and **Estimated cost** always show 0. If the main model run fails, **Main model TTFVT** shows its error.
- **Rapid reply response** -- The response text, the test input, and its length in characters and words.
- **Configuration** -- Main model, rapid model, max tokens, response style, timeout and system prompt.
- **Current settings** -- Enabled globally, transition mode, show indicator, fallback behavior and allowed user tags.
- **Prompts** -- Total and active prompt counts, and each applicable prompt with its domains.
- **Recommendations** -- Suggestions generated from the result.

### Recent tests

After a test runs, the **Recent tests** table lists up to 10 tests from this visit with **Model**, **Ran at** and **Result**. **Passed** means the rapid model produced a reply, whatever the latency check said; otherwise the result is **Failed**. A test that did not run is not listed. Click a row to load its model and message back into the form. **Clear** empties the list.

## Related Articles

- [Models](./models.md)
- [Admin Settings](./admin-settings.md)
- [System Prompts](./system-prompts.md)
