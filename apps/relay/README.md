# @bike4mind/relay

Routes end-to-end encrypted frames between a machine running `b4m-host` and that account's clients
(Desktop, phone), so a machine behind NAT is reachable without an inbound port. The machine dials
out to the relay; clients connect to the relay; both present a short-lived ticket from the backend.
The relay never sees plaintext: it forwards opaque binary frames and logs routing metadata only.

Ships as its own container image. Nothing in this package is imported by `apps/client`,
`apps/workers` or `packages/server-utils` (ESLint enforces it, `ws` included), so it adds nothing
to the Next.js or Lambda bundles.

## Endpoints

| Endpoint                       | Ticket role | What it is                                                                             |
| ------------------------------ | ----------- | -------------------------------------------------------------------------------------- |
| `GET /health`                  | none        | `200 {"status":"ok"}`, or `503` while draining                                         |
| `wss /v1/host`                 | `host`      | The machine's one socket per (account, hostId). A newer one replaces the older (4409). |
| `wss /v1/client?hostId=<uuid>` | `client`    | One socket is one channel to that host.                                                |
| `wss /v1/pair?r=<id>`          | `pair`      | Joins two sockets of one account on one pairing code (see Pairing).                    |

Every WebSocket offers two subprotocols, `b4m-relay.v1` and `ticket.<jws>`; the relay echoes only
`b4m-relay.v1`. A refused upgrade gets a bare HTTP status: 400 (bad query, or a rendezvous id that is not 22 to 64 base64url characters), 401 (no or invalid
ticket, or a reused one), 403 (ticket for another role or host), 404, 429 (connection attempts
per account, or too many open sockets for the account), 503 (draining or at capacity).

## Tickets

Compact JWS signed ES256 by the backend. The relay holds public keys only (one or more, for
rotation). Claims: `sub` (account), `role` (`host` | `client` | `pair`), `hostId`, `deviceId`
(client), `env` (must equal `RELAY_ENV`), `exp` (at most 60 s ahead), `jti` (single use), optional
`nbf`. Client tickets must name the `hostId` in the query and carry a `deviceId`. Host and device
ids are UUIDs, compared case-insensitively.

Each socket must send `{"t":"reauth","ticket":"..."}` with a fresh ticket for the same `sub`,
`role`, `hostId` and `deviceId` at least every 25 minutes (answered with `{"t":"reauthOk"}`), or it
is closed with 4401 (or 1013, try again later, when the relay cannot record the ticket id right
now). That is how sign-out and account changes reach live sockets: the backend
stops minting.

## Messages

Control messages are text JSON; data are binary.

- To the host: `{"t":"open","ch":N,"deviceId":"..."}` when a client attaches, `{"t":"close","ch":N,"code":C}`
  when it leaves; client data arrives as `[ch: uint32 big-endian][payload]`.
- From the host: `[ch][payload]` to send to that client; `{"t":"close","ch":N,"code"?:4000-4999}` to
  close a channel with that code.
- To a client: payloads unprefixed; `{"t":"hostOffline"}` then close 4404 when its host is absent or
  leaves.
- From a client: payloads unprefixed; `{"t":"presence","hostIds":[...]}` answered with
  `{"t":"presence","online":[...]}` for the caller's own hosts.
- Either side: `{"t":"ping"}` answered with `{"t":"pong"}` (for clients that cannot send WebSocket
  pings); `reauth` as above.

## Pairing

`/v1/pair?r=<id>` is a blind rendezvous for pairing two devices of one account: the relay joins two
sockets that present a `pair` ticket for the same account and the same `r`, and forwards their
binary frames unchanged and unread. What the devices run over it (the handshake, the confirmation)
is up to them; the relay learns nothing from it. `r` is an unguessable id, 16 to 48 random bytes as
unpadded base64url, and is never logged.

- The first socket waits. When the second joins, both receive `{"t":"paired"}`. A socket that sends
  binary before that is closed with 1002, since there is nobody to receive it.
- Either side leaving closes the other with 4412. A third socket on a code, or any socket on a code
  already used by a pair, is closed with 4411. A code is single use: once two sockets joined, it is
  refused until the one-time secret it belongs to could no longer be valid.
- A socket that waits alone is closed with 4410 after 5 minutes; a completed pair has 10 minutes
  to finish, then both sockets close with 4410.
- Only `ping` and `reauth` are accepted as control messages here; other text closes the socket with 1002.

Channel ids on a host socket only increase and are never reused. Unknown or malformed control
messages close the socket with 1002: new message types mean a new subprotocol version.

## Limits

All in [`src/limits.ts`](src/limits.ts), each covered by a test:

| Limit                                | Value                                                             | When exceeded                                           |
| ------------------------------------ | ----------------------------------------------------------------- | ------------------------------------------------------- |
| WebSocket message size               | 65,600 bytes on the wire (client frames 65,596 before the prefix) | close 1009                                              |
| Control message size                 | 16 KiB                                                            | close 1009                                              |
| Channels per host                    | 32                                                                | close 4429                                              |
| Client sockets per (account, device) | 8                                                                 | close 4429                                              |
| Sockets per account                  | 256                                                               | HTTP 429                                                |
| Queued bytes per socket              | 4 MiB                                                             | that channel closes with 4413; clients resume by cursor |
| Connection attempts per account      | burst 30, then 1 per 2 s                                          | HTTP 429                                                |
| Control messages per socket          | burst 64, then 10/s                                               | close 4429                                              |
| Sockets per task                     | 20,000 (`RELAY_MAX_CONNECTIONS`)                                  | HTTP 503                                                |
| Liveness                             | ping every 25 s, dropped after 2 unanswered                       | socket terminated                                       |
| Reauth                               | every 25 minutes                                                  | close 4401                                              |
| Pairing wait for the second socket   | 5 minutes                                                         | close 4410                                              |
| Pairing session once joined          | 10 minutes                                                        | close 4410                                              |
| Pairing rendezvous per task          | 2,000, spent ones included                                        | close 4429                                              |
| Pairing rendezvous per account       | 8, spent ones included                                            | close 4429                                              |
| Pairing bytes / messages per socket  | 256 KiB / 128 messages                                            | close 4429, which ends the pair                         |
| Pairing attempts per account         | burst 8, then 1 per 10 s                                          | HTTP 429                                                |

## Logs

One JSON line per event on stdout: `connect` and `disconnect` with `userId`, `hostId` (not on
pairing sockets), `deviceId`, role, close code, who closed, duration, byte and message counts; `reject` with the HTTP status and
an enumerated reason; process lifecycle. No payload, ticket, token or peer address is ever logged;
a test asserts it.

## Configuration

| Variable                   | Required | Meaning                                                                                                                                                 |
| -------------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `RELAY_ENV`                | yes      | The environment served; tickets must carry it as `env`.                                                                                                 |
| `RELAY_TICKET_PUBLIC_KEYS` | yes      | One or more PEM `PUBLIC KEY` blocks (P-256). Literal `\n` is accepted. `not-configured` starts the relay with no keys: healthy, every upgrade gets 503. |
| `RELAY_PORT`               | no       | Default 8080.                                                                                                                                           |
| `RELAY_BIND_HOST`          | no       | Default `0.0.0.0`.                                                                                                                                      |
| `RELAY_MAX_CONNECTIONS`    | no       | Per-task socket cap, default 20,000.                                                                                                                    |

TLS terminates in front of the relay. On SIGTERM it drains: health turns 503, new upgrades are
refused, every socket closes with 1001 (clients reconnect), then the process exits.

## Developing

```bash
pnpm --filter @bike4mind/relay dev        # relay on ws://127.0.0.1:8787 with a local dev key
pnpm --filter @bike4mind/relay ticket --role host --host-id <uuid>
pnpm --filter @bike4mind/relay ticket --role client --host-id <uuid> --device-id <uuid>
pnpm --filter @bike4mind/relay ticket --role pair
pnpm --filter @bike4mind/relay test
pnpm --filter @bike4mind/relay capacity --hosts 5000   # memory per idle connection
docker build -f apps/relay/Dockerfile -t b4m-relay .   # from the repository root
```

The dev key is generated on first use under `apps/relay/.local/` (gitignored) and signs tickets
for the local relay only.

## Scaling

One task per stage today. The path beyond it, specified and not built: each task registers
`(hostId -> task address)` in a shared store when a host connects, and a client that lands on
another task is proxied task to task. The wire protocol above does not change.
