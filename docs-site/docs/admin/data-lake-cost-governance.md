---
title: Data Lake Cost Governance
description: Set the embedding spend and throughput levers for data-lake ingestion, and read the provider's live rate limits to set them from
sidebar_position: 38
last_reviewed: 2026-12-16
tags: [admin, data-lakes, cost, embedding, rate-limits]
---

# Data Lake Cost Governance

These settings bound the money and the provider rate limit that data-lake embedding work (ingestion, reprocessing and convergence) can spend.

Find them under **Settings > General** in the admin sidebar, on the **AI Configuration** tab, in the **Data Lake Cost Governance** group. The **General** settings page needs the `settings:manage` admin permission.

## The levers

| Lever | What it bounds |
|---|---|
| **Data Lake Embedding Spend Enabled** | Master switch. Off halts all provider embedding calls on the data-lake paths; cached embeddings still apply. |
| **Embedding Budget Per Run (USD)** | Most one ingestion or reprocess run (upload batch) may spend. `0` stops runs from spending. |
| **Embedding Budget Per Lake (USD)** | Most one data lake may spend over its lifetime. `0` stops all lakes from spending. |
| **Embedding Budget Per Period (USD)** | Most the whole platform may spend per period. `0` stops all spend. |
| **Embedding Budget Period (hours)** | Length of the period window. Minimum 1. |
| **Embedding Max Calls Per Minute** | Provider embedding calls per minute across all data-lake work. `0` stops all calls. |
| **Embedding Max Tokens Per Minute** | Provider embedding tokens per minute across all data-lake work. `0` stops all calls. |
| **Vectorize Chunk Batch Size** | How many chunks are packed into one vectorize-queue message. Minimum 1. |
| **Cost Tier Multiplier - Individual-Owned Lakes** | Scales the per-run, per-lake and per-owner budgets for lakes owned by a user. `0` stops those lakes from spending. |
| **Cost Tier Multiplier - Organization-Owned Lakes** | Scales the per-run, per-lake and per-owner budgets for lakes owned by an organization. `0` stops those lakes from spending. |
| **Embedding Budget Per Owner Per Period (USD)** | Most one lake owner (the organization for an organization-owned lake, otherwise the user) may spend per period, scaled by that owner's tier. An owner over it pauses only its own lakes until the window resets. Unlike the other budgets, `0` turns this window off. |

For every budget except the per-owner one, `0` means stop, not "use the default".

A lever applies its built-in default only when it has no stored value. If the levers cannot be read, or a stored value is negative or not a number, data-lake embedding stops until the value is fixed; it never falls back to a default.

The two throughput levers are complementary and a call must fit both. A call cap alone does not bound tokens, because one call carries a batch of passages.

Query-side embedding (searching a lake) does not pass through these levers, so a search never waits behind a bulk re-index. It still draws on the same provider quota.

## Spend notifications

When a lever stops, throttles or denies data-lake embedding, the affected lake's owner gets an email, as do the owner, co-owners, managers and billing managers of the organization that owns the lake or holds an owner or curator grant on it. Each recipient gets a separate message, a notice goes to at most 20 recipients, and a spend-switch or rate-limit notice repeats at most once an hour per lake. A lake also triggers one email when its spend crosses 80% of **Embedding Budget Per Lake (USD)**. A platform-owned lake's notices go to platform admins instead.

## Provider limits

Below the levers, the **Provider limits** panel has a **Check provider limits** button. It asks the configured embedding provider what it currently allows, using the platform's embedding credential (never your personal key), and shows:

- the measured tokens/min and requests/min, and the provider and model;
- what percentage of each measured ceiling your current **Embedding Max Tokens Per Minute** and **Embedding Max Calls Per Minute** represent;
- a suggested **Embedding Max Tokens Per Minute** of 60% of the measured ceiling, leaving the rest for query-side embedding.

A rate limit belongs to the provider organization behind the key, so it can differ between environments. Use the button before you set the throughput levers.

:::note This costs one small embedding call
The limits only come back on a real provider response, so each press spends a few tokens. The panel never checks on its own; opening the page reads nothing.
:::

### When it says the limits are unavailable

The panel shows "Not available for" the provider and model, with one of these reasons:

- **Bedrock** publishes quotas through AWS Service Quotas rather than response headers.
- **Ollama** runs locally and imposes no provider rate limit.
- **No credential configured**: there is no account whose limits could be read. Set the provider key first.
- **Could not reach the provider**, the provider returned an HTTP error, or the response carried no rate-limit headers.

If the request itself fails, the panel shows "Could not read the provider limits. This is unknown, not unlimited - leave the levers as they are and retry."

## Ceiling changes in the logs

OpenAI embedding responses carry the rate-limit ceiling in their headers, so each process logs what it sees at no extra cost. Each line names the provider account: the OpenAI organization, or a fingerprint of the credential when the response does not name one.

- The first ceiling a process sees for an account logs an info line containing `[embedding-limits]` and `ceiling measured`. After a key rotation to a different OpenAI organization, a new account appears here.
- A ceiling that changes for an account it already saw logs a warning containing `ceiling CHANGED`, with the old and new figures.
- When an account has 10% or less of its token or request window left, a warning containing `is at or below 10%` is logged, at most once a minute per account.

This logging covers OpenAI only. Other providers are read only on demand with **Check provider limits**.

A user can store their own provider key under **Profile menu > More > API Keys**, and their embedding calls then report their own account's ceiling. Check which account a line names before reconciling a platform lever against its figure.

The logs tell you a reconciliation is due; they do not change any lever. Press **Check provider limits** and adjust the levers yourself.

## Troubleshooting

**A file failed with "data-lake cost governance denied it".** A lever denied the embedding call. The message names the reason, such as the spend switch, a rate limit or a budget. Adjust that lever, then re-index the file with **Re-process**.

**A lever change did not take effect.** Settings are cached in each process for up to five minutes, so a running worker can keep the previous value for a few minutes after you save.

**Indexing is slower than expected.** Compare each throughput lever with the measured ceiling from **Check provider limits**. A lever set far below the measured capacity throttles bulk re-indexing.

**A single file will not index no matter what.** If one message's tokens exceed the whole **Embedding Max Tokens Per Minute** window, waiting cannot help and the denial is not retried. Raise **Embedding Max Tokens Per Minute** or lower **Vectorize Chunk Batch Size** so each message is smaller.
