---
title: Functions
description: List, read, review, and call the live functions you own or that were shared with you, get each result with a stamp of what it ran on, and write, test, promote, and share your functions.
sidebar_position: 7
last_reviewed: 2026-12-16
---

# Functions

A function is a Python artifact you saved as a function and promoted to live after its tests passed on the server. You list the live functions you reach with `GET /api/v1/functions`, read one with `GET /api/v1/functions/{id}`, and call one with `POST /api/v1/functions/{id}/invoke`. A function someone shared with you is [reviewed](#review-a-function-shared-with-you) with `POST /api/v1/functions/{id}/review` before you call it. You can also [author a function](#author-a-function) from nothing to live and shared without opening the app. Use your deployment's base URL; the hosted URL is `https://app.bike4mind.com/api/v1`.

This page covers how functions behave. For every route, field and status code, see **Functions** in the [API reference](https://app.bike4mind.com/api/v1/docs).

## Create a Functions key

Open the **API Keys** tab as described in [Call the API from a script](../tutorials/call-the-api-from-a-script.md#1-create-an-api-key), select **Create API Key**, and pick the **Functions** access level. The key holds the `functions:invoke` scope, which names the calling routes on this page and the MCP routes ([Functions over MCP](./functions-mcp.md)). A function that calls an MCP tool can also read through a read-only tool of a platform connector to the declared server, when the caller has no connection of their own to it. Tick **Also write, test, promote, and share your functions** to add `functions:author`, which names the [authoring routes](#author-a-function). The two may share a key. A Functions key holds no other scope: a request to mint one with any other scope is refused. `functions:author` calls nothing, and `functions:invoke` authors nothing. The **Functions** level appears only while callable functions are turned on for your account.

An app that signs you in with Bike4Mind can hold the same two scopes on the short-lived key its server exchanges for you, once an admin grants them to the app and you approve them on its consent screen. That key may also hold `ai:generate` and `me:read`, and it reaches the routes its scopes name, nothing else. See [Building on B4M](../developers/building-on-b4m.md), section 5.

Each call answers for the key's owner. A key reaches the live functions its owner owns and the live functions other people shared with them. A draft, a turned-off function, a function whose artifact was deleted, and another person's function that was not shared with you all answer `404`, the same as an id that does not exist.

## List your live functions

```bash
curl https://app.bike4mind.com/api/v1/functions \
  -H 'Authorization: Bearer <your-api-key>'
```

The list is [paged with a cursor](./reference.md#pagination).

`group` says whose the function is: `own`, `shared`, or `platform` for one [offered to everyone signed in](#functions-offered-to-everyone-signed-in). A function both shared with you and offered to everyone signed in lists as `shared`, and stays listed when the offer ends. Your own function is always `own`.

`review_status` is `null` on your own functions. On a `shared` or `platform` function it is `needs_review` until you allow it, `allowed` once you have, and `withdrawn` after you take the allow back. A function whose interface changed since you allowed it reads `needs_review` again. Only an `allowed` function can be called. When two functions you reach have the same name, the shared one's `slug` ends in `_` and the last six characters of its id.

### Trust labels

`trust_label` is set on every live function, in the list, in a single read, and in each call's `stamp`. `verified` means a cited worked example passed on the server when the function was promoted; `unverified` means none was checked. `platform` is a `verified` function curated and checked by Bike4Mind.

Only a Bike4Mind admin gives the `platform` label, and only to a live, `verified` function. The label is never read from a function's name or description. Changing the function's code, data files, or sources returns it to draft and removes the label, and so does a promotion or examples change that leaves it `unverified`. Promoting it again, even as `verified`, does not bring the label back; only an admin can.

### Functions offered to everyone signed in

An admin can offer a `platform` function to everyone signed in. Every person then finds it under **Shared with me**, the same as a function shared with them, and reviews it before their first call. Over the API it lists and reads with `group: "platform"` and `shared_via: "signed_in"` before and after the review, and calls once reviewed. If it is also shared with you, it lists and reads as that share instead, with `group: "shared"`. The offer needs the label: it ends at once when an admin withdraws it or removes the label, or when an edit removes the label. When an admin withdraws the offer or removes the label, a person the offer alone reached starts at review again if it is offered again. An offer never shows you the function's code or its data files. A call's `stamp` lists each data file by its hash and size with an empty `name`.

## Find your functions in the app

The **Functions** page in the app's navigation lists the functions you own under **Mine** and the functions others shared with you under **Shared with me**. Search matches a function's name and description. Each row shows its state (**Draft**, **Live** or **Off**) and its trust label, and a shared row also shows its owner and its review (**Pending review**, **Reviewed** or **Turned off**).

Open one of your own functions to see its inputs and outputs, its label, the data it reads, and its calls in the last 30 days, with who called, the promotion that ran, and how long it took. A call made with one of your own API keys names the key. A call by someone you shared the function with reads "A recipient", with no name or key. **Call function** on an artifact's Function tab runs in your browser and does not appear in the call log.

Open a shared function to review its inputs and outputs and turn on **Allow calls**. You never see its code or the contents of its data files. A function leaves **Shared with me** when its owner removes your share or turns it off. While its owner edits it, a shared function stays listed and callable at its last promoted version.

A data file is pinned by choosing it from your files. Only a file you uploaded can be pinned. A file deleted after you chose it is refused as not found.

## Read a function

```bash
curl https://app.bike4mind.com/api/v1/functions/<function-id> \
  -H 'Authorization: Bearer <your-api-key>'
```

The response is `{ "data": { ... } }` with the list fields plus `input_schema` and `output_schema`, the JSON Schemas of the function's inputs and outputs, `mcp_tools` (the MCP tools it may call on your connections, by server host, empty when it declares none), and three fields about a share: `shared_by` (the `name` of who shared it), `shared_via` (`person`, `project`, `organization`, or `signed_in` for a [function offered to everyone signed in](#functions-offered-to-everyone-signed-in)), and `review_hash`. The three share fields are `null` on your own functions. A function shared with you can be read before you review it, and the read carries the `review_hash` an allow sends back. The pinned code, its data files, and its sources are never returned.

## Review a function shared with you

A function someone shares with you is listed with `review_status: "needs_review"`, and a call to it answers `403` with `errorCode: "review_required"` until you allow it. Read it first, then send back the `review_hash` you were shown:

```bash
curl https://app.bike4mind.com/api/v1/functions/<function-id>/review \
  -H 'Authorization: Bearer <your-api-key>' \
  -H 'Content-Type: application/json' \
  -d '{"action":"allow","review_hash":"<review_hash>"}'
```

The answer is the function as a read returns it, now with `review_status: "allowed"`, and your next call runs. An allow keeps the mode you chose in the app for when chat and agent runs ask before calling it, or the default on a first allow; the API does not change it, and calls over this API never ask. Send `{"action":"withdraw"}` to take the allow back; calls are refused with `review_required` again until you allow it once more. This is the same review as **Allow calls** in the app, and either one shows in the other.

The route needs `functions:invoke`. Only a function shared with you can be reviewed: your own function, a function not shared with you, and an id that does not exist answer `404`. If the function's interface changed after you read it, an allow answers `409` with `code: "review_conflict"`; read it again and allow the new `review_hash`. A withdraw of a function you never allowed answers `409` with `code: "not_reviewed"`.

## Call a function

```bash
curl https://app.bike4mind.com/api/v1/functions/<function-id>/invoke \
  -H 'Authorization: Bearer <your-api-key>' \
  -H 'Content-Type: application/json' \
  -d '{"input":{"load":2000,"span":4,"elastic_modulus":70000000000,"second_moment":0.00001}}'
```

The body carries the inputs under `input`, shaped by `input_schema`. A successful call answers `200` with `output`, shaped by `output_schema`, and `stamp`. Here the function returns the midspan deflection of a simply supported beam under a midspan point load, `load * span^3 / (48 * elastic_modulus * second_moment)`:

```json
{
  "output": { "deflection": 0.0038095238095238095 },
  "stamp": {
    "function_id": "<function-id>",
    "slug": "beam_midspan_deflection",
    "pin_version": 5,
    "pin_seq": 2,
    "code_hash": "<sha256 of the pinned code>",
    "input_hash": "<sha256 of the canonical input>",
    "runtime": { "kind": "pyodide-server", "version": "<runtime version>", "lock_hash": "<sha256>" },
    "packages": [{ "name": "numpy", "version": "<version>" }],
    "data": [],
    "uses": [],
    "trust_label": "verified",
    "surface": "rest",
    "duration_ms": 12,
    "called_at": "2026-01-01T00:00:00.000Z"
  }
}
```

The stamp records which pinned version ran, the hashes of its code and your input, and the runtime and packages it ran on, so you can tell later exactly what produced a result. `input_hash` does not change with key order.

## Run a long call

A call made as above waits for the result and stops at 45 seconds. For a function that runs longer, send `"mode": "async"`:

```bash
curl https://app.bike4mind.com/api/v1/functions/<function-id>/invoke \
  -H 'Authorization: Bearer <your-api-key>' \
  -H 'Content-Type: application/json' \
  -d '{"input":{"load":2000,"span":4,"elastic_modulus":70000000000,"second_moment":0.00001},"mode":"async"}'
```

Every check a waiting call makes (the key, the function, the inputs, and their size) runs before the call is queued, so a refused call answers with the same error either way. An accepted call answers `202`:

```json
{ "call_id": "<call-id>", "status": "queued" }
```

Poll the call with the same key:

```bash
curl https://app.bike4mind.com/api/v1/functions/calls/<call-id> \
  -H 'Authorization: Bearer <your-api-key>'
```

`status` is `queued`, then `running`, then `finished`. A finished call carries `outcome`. When `outcome` is `ok`, the answer has `output` and `stamp`, as a waiting call does. Any other outcome carries `error`, and `stamp` when the function ran. A call is readable only by the user who made it, for 24 hours. After that, or for any other id, the poll answers `404`. A call that stopped before it finished, or that was still queued 40 minutes after it was sent, reads `finished` with `outcome` set to `error` and an `error` asking you to send it again.

To stop a call you no longer need, cancel it with the same key while it is `queued` or `running`:

```bash
curl -X POST https://app.bike4mind.com/api/v1/functions/calls/<call-id>/cancel \
  -H 'Authorization: Bearer <your-api-key>'
```

The answer is the call as a poll reads it: `finished`, with `outcome` set to `cancelled`. A queued call never runs. A running call is left to end, but what it returns is discarded, so a later poll still reads `cancelled`. A call that already finished is returned unchanged. Only the user who made the call can cancel it; any other id answers `404`. On the [Bike4Mind MCP server](./mcp-server.md), `stop_job` cancels a `call_function` call. Calls through [Functions over MCP](./functions-mcp.md) and from chat wait for their result, so there is nothing to cancel.

## Author a function

With `functions:author` a key writes, tests, promotes, and shares its owner's own functions, with no visit to the app. Each route answers for the key's owner only: a function shared with you and another person's function both answer `404`, the same as an id that does not exist. Every route is refused with `403` while callable functions are turned off for your account.

The authoring routes are under **Functions** in the [API reference](https://app.bike4mind.com/api/v1/docs). Their `403` response names `functions:author`.

A typical run from nothing to shared:

1. `POST /api/v1/functions` creates a draft from `code` (Python with a `FUNCTION` contract and a `run` function) and `contract` (the `FUNCTION` object as JSON). The name in the contract is fixed from then on.
2. `PUT /api/v1/functions/{id}/examples` saves cited worked examples. One passing cited example makes the function `verified` when you promote it.
3. `POST /api/v1/functions/{id}/test-runs` runs the declared tests on the server.
4. `POST /api/v1/functions/{id}/promote` makes the function live once every declared test and worked example has passed on the server.
5. `GET /api/v1/functions/{id}/recipient?email=<address>` looks up a person by their exact address.
6. `PUT /api/v1/functions/{id}/share` shares the live function. Each person reviews it before calling it.

The same key then calls it with `functions:invoke`.

A refused request carries `error` and, where the reason is one you can act on, `code`: for example `version_changed` when the function changed since you read it (read it again and resend with the new `pin_version`), `invalid_contract` with `problems`, `name_changed`, `not_live` when you share a draft, and `no_cases` when you promote a function with no test and no worked example. A body that does not fit the route answers `422`. A test run or promotion answers `503` while no function runtime is available.

## Limits

- The input may be up to 5 MiB, and so may the output. An output too large to return answers `502` with `outcome` set to `output_too_large`.
- A saved function can read up to 10 data files and, separately, up to 10 sources, so a call sees at most 20 under `/data`. Together they stay within the size an administrator sets as **Callable Functions: Data Per Function (MB)**, where each source counts at the most it can fetch.
- The function runs for at most 30 seconds unless your organization sets a longer **Callable Function Time Limit (seconds)** (up to 795). A call that waits for its result still has 45 seconds to finish; use `"mode": "async"` to run to the full limit.
- A function that calls a tool with `b4m_tools.call_tool` (on the caller's connection to the declared server, or with none, on a platform connector to it) runs again from the start after each call, replaying the answers of the earlier calls, and every run and tool call spends the same call time, so make the tool calls first and do heavy work after them.
- Requests are rate limited per user and per route, at your account's per-minute limit. Each response carries the rate-limit headers.

## Errors

Each route's status codes, `errorCode` and `code` values are in the [API reference](https://app.bike4mind.com/api/v1/docs). These are the cases that need more than the reference says:

- `429` has two causes. You passed the rate limit, or you already have as many asynchronous calls queued or running as your organization's **Callable Function Pending Call Limit** allows (10 unless it sets another). In the second case `errorCode` is `concurrency_limit_exceeded` and `limit` is the cap; send the call again when one finishes.
- `502` with `outcome` set to `output_invalid`: the `error` names the first output field that does not fit and why, for example `The function returned outputs that do not fit its output schema. Output report must be at most 2000 characters (it has 4000).` A text field without a `maxLength` holds at most 2000 characters.
- `503` and `504` on a self-hosted install: `"mode": "async"` is not available there, so an asynchronous call answers `503`, and a `504` says that a time limit above 45 seconds cannot be used.
