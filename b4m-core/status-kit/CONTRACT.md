# Status endpoint contract

What the Bike4Mind status hub expects from a product's status endpoint. `createStatusHandler` meets all of it; a product that writes its own endpoint must too. `runConformance` and the `b4m-status-kit-conformance` command check these rules, and `src/conformance.ts` must stay in sync with this file.

Schema version: **1**.

## Requests

| Request                                                                                              | Answer                                                |
| ---------------------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| `GET`, no `Authorization`                                                                            | `200` (or `503`, below) with the anonymous body       |
| `GET`, `Authorization: Bearer <detail token>`                                                        | `200` (or `503`) with the detailed body               |
| `GET`, any other `Authorization` (wrong token, a token when none is configured, a non-Bearer scheme) | `401`. Never a silent downgrade to the anonymous tier |
| `HEAD`                                                                                               | the same status code as `GET`, no body                |
| any other method                                                                                     | `405` with `Allow: GET, HEAD`                         |

The endpoint answers at its final URL. The hub does not follow redirects, so a `3xx` is a failure.

## Responses

- `Content-Type: application/json`.
- `Cache-Control: no-store`. A CDN in front of the endpoint may still cache it briefly, but `checkedAt` must stay within 5 minutes of now.
- `503` exactly when `status` is `major_outage`, `200` otherwise. The body has the same shape either way, so a plain uptime monitor and the hub agree.

## Anonymous body

Exactly these three keys, nothing else:

| Key             | Type                                                              | Meaning                                |
| --------------- | ----------------------------------------------------------------- | -------------------------------------- |
| `status`        | `operational` \| `degraded` \| `partial_outage` \| `major_outage` | overall state                          |
| `checkedAt`     | ISO 8601 timestamp                                                | when the checks behind this answer ran |
| `schemaVersion` | integer >= 1                                                      | `1` for this contract                  |

## Detailed body

The anonymous keys plus `checks`, an array of at most 100 reports:

| Key         | Type                                                               | Meaning                                             |
| ----------- | ------------------------------------------------------------------ | --------------------------------------------------- |
| `name`      | string matching `^[a-z0-9][a-z0-9_.-]{0,63}$`, unique in the array | the check                                           |
| `status`    | `ok` \| `degraded` \| `down`                                       | its result                                          |
| `critical`  | boolean                                                            | whether it being down is a major outage             |
| `latencyMs` | number >= 0                                                        | how long it took                                    |
| `message`   | string, optional, at most 500 characters                           | why it is not ok. Never a response body or a secret |

`status` must equal the aggregate of `checks`: any critical check `down` is `major_outage`, any other check `down` is `partial_outage`, any check `degraded` is `degraded`, otherwise `operational`.

## Compatibility

The hub ignores keys it does not know, so a product may add keys to the detailed body without a schema bump. Removing or retyping a key, or changing what a value means, bumps `schemaVersion`. The conformance check fails a `schemaVersion` newer than the kit running it, so upgrade the kit first.
