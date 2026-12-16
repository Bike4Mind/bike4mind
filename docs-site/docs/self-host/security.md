---
title: Self-Host Security and Remote Access
description: Harden a Compose install before remote users reach it, then share it over a Tailscale tailnet or a public domain behind the bundled Caddy proxy.
sidebar_position: 4
last_reviewed: 2026-12-16
---

# Self-Host Security and Remote Access

This page lists what to change before other people reach your instance, and the two supported ways to expose it.

## Prerequisites

- A working local stack from the [quickstart](./index.md).
- Your admin account, created through the bootstrap email.

## Security notes

The base stack is for a single trusted host. MongoDB, ElasticMQ, Mailpit, MinIO, and the optional Ollama, SearXNG, image generation (`imagegen`), and OpenSearch services are published on `127.0.0.1` only. To keep the app, WebSocket gateway, or completions API port on the host as well, bind it to `127.0.0.1` with a Compose override, as `compose.caddy.yaml` does. On Linux, read Docker's [packet filtering and firewalls](https://docs.docker.com/engine/network/packet-filtering-firewalls/) guide before you use ufw with Docker-published ports.

Before allowing remote traffic, bootstrap your admin account and review registration and invites. Enable MongoDB authentication, replace the MinIO credentials from the template (update the matching `AWS_*` values), and use real SMTP. Keep the backing ports private and put the app and realtime gateway behind HTTPS.

For a custom proxy, forward the original `Host` and `X-Forwarded-Proto`, proxy WebSocket upgrades, and set `TRUSTED_PROXY_HOPS` to the number of trusted proxies that append to `X-Forwarded-For`. By default the app ignores forwarding headers and uses the TCP peer address. When you set `TRUSTED_PROXY_HOPS`, the app port must be reachable only through those proxies.

Run the [read-only production preflight](https://github.com/bike4mind/bike4mind/blob/main/scripts/selfhost_production_preflight.py) with your hardened Compose files and profiles. Replace or remove the Mailpit service as well as configuring `MAIL_*`. With Caddy, include your hardening override last:

```bash
python3 scripts/selfhost_production_preflight.py -f compose.selfhost.yaml -f compose.caddy.yaml \
  -f compose.production.yaml \
  --env-file .env.selfhost --profile proxy
```

In this example, `compose.production.yaml` is your own hardening override; the repository does not ship one. The preflight reads the resolved Compose configuration. After it passes, verify from another machine: reachable ports, HTTPS, email sign-in, and a streaming chat.

### Browser downloads from a private object store

The app signs object URLs against the internal `AWS_ENDPOINT_URL_S3` by default. If a browser-facing download, such as a QuestMaster ZIP export, links to `minio:9000`, set `S3_PRESIGN_ENDPOINT=http://localhost:9000` for local use (or your remapped MinIO API port). The value must be an absolute HTTP or HTTPS URL. Keep `AWS_ENDPOINT_URL_S3` on the internal backend. Remote browsers need a reachable HTTPS S3 API origin for the same buckets. Preserve the signed host, path, and query through any proxy.

## Share your instance with friends (secure internet exposure)

### Path A: Tailscale tailnet (recommended for friends)

The override runs a Tailscale sidecar that serves the app over HTTPS with [Tailscale Serve](https://tailscale.com/kb/1312/serve), which shares a service with the devices in your tailnet. [Tailscale Funnel](https://tailscale.com/kb/1223/funnel) is Tailscale's separate option for public access, and this override does not turn it on. Following Tailscale's [HTTPS setup](https://tailscale.com/kb/1153/enabling-https), open the **DNS** page of the Tailscale admin console, enable MagicDNS if it is not already on, and under **HTTPS Certificates** select **Enable HTTPS**. Tailscale notes that this publishes your machine names and tailnet DNS name on a public ledger. Then set `TS_AUTHKEY` in `.env.selfhost`. The override publishes no host ports of its own.

The override binds the app to loopback and sets `TRUSTED_PROXY_HOPS=1`. Before starting, also bind the WebSocket and completions ports (`3001` and `8788` by default) to `127.0.0.1` with a Compose override of your own, as `compose.caddy.yaml` does for Path B.

```bash
docker compose -f compose.selfhost.yaml -f compose.tailscale.yaml \
  --env-file .env.selfhost --profile tailnet up -d
```

The node's full DNS name is its machine name followed by your tailnet DNS name, which the **DNS** page of the admin console shows ([MagicDNS](https://tailscale.com/kb/1081/magicdns)). The override sets the container's hostname from `TS_HOSTNAME` (default `bike4mind`). Set `APP_URL=https://<node-name>` and `WEBSOCKET_URL=wss://<node-name>/ws` with that name, then rerun the start command.

Published artifact pages under `/p/` build their Content-Security-Policy from the `Host` and `X-Forwarded-Proto` headers. If one fails to load its assets over the tailnet, use Path B. The sidecar routes `/` to the app and `/ws` to the WebSocket gateway.

The [Headscale override](https://github.com/bike4mind/bike4mind/blob/main/compose.headscale.yaml) runs a separate tailnet control plane. Configure `server_url` and TLS in `selfhost/headscale/config.yaml`, and give the app its own HTTPS route.

### Path B: public domain with the bundled Caddy proxy

Point a DNS record for your hostname at the host, allow inbound TCP 80 and 443 (Caddy also listens on UDP 443 for HTTP/3), and apply the [Caddy env settings](https://github.com/bike4mind/bike4mind/blob/main/selfhost/env-additions.txt). Set `B4M_DOMAIN=chat.example.com`, `APP_URL=https://chat.example.com`, and `WEBSOCKET_URL=wss://chat.example.com/ws` using your hostname.

```bash
docker compose -f compose.selfhost.yaml -f compose.caddy.yaml \
  --env-file .env.selfhost --profile proxy up -d
```

Caddy [provisions and renews](https://caddyserver.com/docs/automatic-https) the TLS certificate and redirects HTTP to HTTPS. The Caddyfile routes `/ws` to the WebSocket gateway, and the override binds the direct app, WebSocket, and completions ports to loopback. Always use `compose.caddy.yaml` together with `--profile proxy`.

The standalone completions and turns APIs are not published directly by default. The web app forwards only `/api/v1/turns` to the service for the browser chat composer, and the service authenticates every request. To expose them for the CLI, enable the sample route in the [Caddyfile](https://github.com/bike4mind/bike4mind/blob/main/selfhost/caddy/Caddyfile), set `CHAT_COMPLETION_PUBLIC_URL` to the HTTPS app origin, and run `up -d --force-recreate caddy app` with the same Compose files and profiles.

Also configure a host or cloud firewall that allows only ports 80 and 443 inbound.

## Next steps

- [Configuration reference](./configuration.md) - the `MAIL_*`, MinIO, and URL settings this page changes.
- [Operations](./operations.md) - back up before you open the instance to other people.
- [Troubleshooting](./troubleshooting.md) - fix 403 writes and realtime problems behind a proxy.
