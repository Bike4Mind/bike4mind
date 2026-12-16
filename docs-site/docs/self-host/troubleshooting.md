---
title: Self-Host Troubleshooting
description: Check container status and logs, fix common self-host problems, and see what the open core includes.
sidebar_position: 5
last_reviewed: 2026-12-16
---

# Self-Host Troubleshooting

This page helps you diagnose a Compose install and explains what the self-hosted open core covers.

## Check status and logs

```bash
docker compose -f compose.selfhost.yaml --env-file .env.selfhost ps -a
docker compose -f compose.selfhost.yaml --env-file .env.selfhost logs --tail 100 validate-secrets createbuckets app chatcompletion worker ws
```

Add your usual override files and profiles to these commands.

## Common problems

| Symptom | Check |
| --- | --- |
| Port already in use | Set the matching `*_HOST_PORT` variable. The env template lists most of them as commented examples; `WS_HOST_PORT`, for the WebSocket port, is named only in the comment above `WEBSOCKET_URL`. If the app or WebSocket port changes, update `APP_URL` or `WEBSOCKET_URL` too. Use an origin with scheme, host, and optional port for `APP_URL`. |
| Secret validation fails | Make sure `SECRET_ENCRYPTION_KEY` is 64 hex characters (or, on a throwaway evaluation install with `B4M_ALLOW_PLAINTEXT_SECRETS=true`, still the non-empty template value), and `SECRET_ENCRYPTION_KEY_PREVIOUS` is empty, `not-configured`, or 64 hex characters. The validation script ships inside the app image, so a missing script means the checkout and app image are out of sync. |
| Writes return 403 | Set `APP_URL` to the exact origin in your browser. With a proxy, use its HTTPS origin. |
| No sign-in email | With the template's default mail settings, sign-in codes go to the bundled Mailpit: open `http://localhost:8025` on the Docker host (or the port you set in `MAIL_UI_HOST_PORT`). With your own SMTP settings, check them and your provider's logs. Use the email-code flow for initial admin setup. |
| No models or no reply | Check provider credentials or `ollama list`. Select an available model explicitly. Check the `chatcompletion` logs and `curl -fsS http://localhost:8788/health` for the default direct setup. |
| Replies appear only after refreshing | Check `WEBSOCKET_URL`, the proxy's `/ws` route, and the `ws` and `subscriber-fanout` logs. Rebuild `ws` with the app when you update. |
| Upload or import stalls | Check `createbuckets`, the MinIO logs, and the app and worker logs. Both the FabFile and history-import buckets need the put-event webhook. After correcting the buckets, rerun the initializer with `docker compose -f compose.selfhost.yaml --env-file .env.selfhost run --rm createbuckets`. The worker's periodic scan recovers FabFile uploads whose notification was missed. For history and notebook imports, verify the job completes and the imported content appears. |

## What you get (and don't)

The open core includes chat, notebooks, artifacts, realtime updates, and background processing. Agent execution uses the optional `agent-executor` profile. Hosted billing, entitlements, and premium features follow the [open/closed boundary](https://github.com/bike4mind/bike4mind/blob/main/CONTRIBUTING.md#the-openclosed-boundary). Python artifacts fetch Pyodide from a CDN by default. Set `PYODIDE_BASE_URL` to a local mirror for offline use.

For Kubernetes, see the [evaluation chart](https://github.com/bike4mind/bike4mind/blob/main/selfhost/kubernetes/README.md).

### Background capability inventory guard

For worker coverage, see the [worker registrations](https://github.com/bike4mind/bike4mind/blob/main/apps/workers/src/selfhost/main.ts), the [static inventory](https://github.com/bike4mind/bike4mind/blob/main/packages/scripts/src/selfhostParityInventory.ts), and the [policy](https://github.com/bike4mind/bike4mind/blob/main/packages/scripts/src/selfhostParityPolicy.ts). If the [guard](https://github.com/bike4mind/bike4mind/blob/main/packages/scripts/src/selfhostParityInventory.repo.test.ts) detects changed wiring, review the declaration, schedule, and local registration before updating the policy. Verify the workflows you depend on against your deployment.

## Get help

Ask questions in [GitHub Discussions](https://github.com/bike4mind/bike4mind/discussions).

## Next steps

- [Quickstart](./index.md) - start again from a clean checkout.
- [Configuration reference](./configuration.md) - check host ports, URLs, and provider keys.
- [Security and remote access](./security.md) - fix proxy and remote-access settings.
