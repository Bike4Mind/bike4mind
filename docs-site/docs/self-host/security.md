---
title: Self-Host Security and Remote Access
description: Harden a Compose install before remote users reach it, then share it over a Tailscale tailnet or a public domain behind the bundled Caddy proxy.
sidebar_position: 4
---

# Self-Host Security and Remote Access

This page lists what to change before other people reach your instance, and the two supported ways to expose it.

## Prerequisites

- A working local stack from the [quickstart](./index.md).
- Your admin account, created through the bootstrap email.

## Security notes

The base stack is for a single trusted host. MongoDB, ElasticMQ, Mailpit, MinIO, and the optional Ollama, SearXNG, image generation (`imagegen`), and OpenSearch services are published on `127.0.0.1` only. The app, WebSocket gateway, and completions API are published on all host interfaces. On Linux, Docker routes published-port traffic around ufw rules, so bind ports to loopback (as the Caddy override does) rather than relying on a ufw rule alone.

Before allowing remote traffic, bootstrap your admin account and review registration and invites. Enable MongoDB authentication, replace the MinIO credentials from the template (update the matching `AWS_*` values), and use real SMTP. Keep the backing ports private and put the app and realtime gateway behind HTTPS.

For a custom proxy, forward the original `Host` and `X-Forwarded-Proto`, proxy WebSocket upgrades, and set `TRUSTED_PROXY_HOPS` to the number of trusted proxies that append to `X-Forwarded-For`. By default the app ignores forwarding headers and uses the TCP peer address. When you set `TRUSTED_PROXY_HOPS`, the app port must be reachable only through those proxies.

Run the [read-only production preflight](https://github.com/bike4mind/bike4mind/blob/main/scripts/selfhost_production_preflight.py) with your hardened Compose files and profiles. Replace or remove the Mailpit service as well as configuring `MAIL_*`. With Caddy, include your hardening override last:

```bash
python3 scripts/selfhost_production_preflight.py -f compose.selfhost.yaml -f compose.caddy.yaml \
  -f compose.production.yaml \
  --env-file .env.selfhost --profile proxy
```

In this example, `compose.production.yaml` is your own hardening override; the repository does not ship one. The preflight does not prove live TLS, mail, or authentication, so from another machine, verify reachable ports, HTTPS, email sign-in, and a streaming chat.

### Browser downloads from a private object store

The app signs object URLs against the internal `AWS_ENDPOINT_URL_S3` by default. If a browser-facing download, such as a QuestMaster ZIP export, links to `minio:9000`, set `S3_PRESIGN_ENDPOINT=http://localhost:9000` for local use (or your remapped MinIO API port). The value must be an absolute HTTP or HTTPS URL. Keep `AWS_ENDPOINT_URL_S3` on the internal backend. Remote browsers need a reachable HTTPS S3 API origin for the same buckets. Preserve the signed host, path, and query through any proxy.

## Share your instance with friends (secure internet exposure)

### Path A: Tailscale tailnet (recommended for friends)

The override runs a Tailscale sidecar that serves the app over HTTPS with Tailscale Serve, which shares a service within your tailnet (Tailscale Funnel is the separate option for public access, and this override does not use it). Tailscale's [HTTPS setup](https://tailscale.com/kb/1153/enabling-https) requires MagicDNS to be enabled for your tailnet. Enable MagicDNS and HTTPS certificates, and set `TS_AUTHKEY` in `.env.selfhost`. The override publishes no host ports of its own.

The override binds the app to loopback and sets `TRUSTED_PROXY_HOPS=1`. It leaves the standalone WebSocket and completions ports (`3001` and `8788` by default) published on all host interfaces. Before starting, bind them to loopback with a Compose override of your own, or block direct traffic to them with firewall rules that cover Docker-published ports.

```bash
docker compose -f compose.selfhost.yaml -f compose.tailscale.yaml \
  --env-file .env.selfhost --profile tailnet up -d
```

Read the node's DNS name from the Tailscale admin console or the `tailscale` service logs. Set `APP_URL=https://<node-name>` and `WEBSOCKET_URL=wss://<node-name>/ws`, then rerun the start command.

If a published artifact page under `/p/` fails to load its assets over the tailnet, use Path B. Chat, notebooks, and realtime updates work over the tailnet.

The [Headscale override](https://github.com/bike4mind/bike4mind/blob/main/compose.headscale.yaml) runs a separate tailnet control plane. Configure `server_url` and TLS in `selfhost/headscale/config.yaml`, and give the app its own HTTPS route.

### Path B: public domain with the bundled Caddy proxy

Point a DNS record for your hostname at the host, allow inbound TCP 80 and 443 (Caddy also listens on UDP 443 for HTTP/3), and apply the [Caddy env settings](https://github.com/bike4mind/bike4mind/blob/main/selfhost/env-additions.txt). Set `B4M_DOMAIN=chat.example.com`, `APP_URL=https://chat.example.com`, and `WEBSOCKET_URL=wss://chat.example.com/ws` using your hostname.

```bash
docker compose -f compose.selfhost.yaml -f compose.caddy.yaml \
  --env-file .env.selfhost --profile proxy up -d
```

Caddy provisions and renews the TLS certificate, routes `/ws` to the WebSocket gateway, and the override binds the direct app, WebSocket, and completions ports to loopback. Always use `compose.caddy.yaml` together with `--profile proxy`.

The standalone completions and turns APIs stay internal by default. To expose them for the CLI, enable the sample route in the [Caddyfile](https://github.com/bike4mind/bike4mind/blob/main/selfhost/caddy/Caddyfile), set `CHAT_COMPLETION_PUBLIC_URL` to the HTTPS app origin, and run `up -d --force-recreate caddy app` with the same Compose files and profiles.

The Caddy override is defense in depth, not a substitute for a host or cloud firewall that allows only 80 and 443 inbound.

## Next steps

- [Configuration reference](./configuration.md) - the `MAIL_*`, MinIO, and URL settings this page changes.
- [Operations](./operations.md) - back up before you open the instance to other people.
- [Troubleshooting](./troubleshooting.md) - fix 403 writes and realtime problems behind a proxy.
