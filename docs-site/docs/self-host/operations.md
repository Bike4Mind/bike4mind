---
title: Self-Host Operations
description: Update the stack or build it from source, upgrade the bundled MongoDB from 7.0 to 8.0, back up and restore your data, and rotate the encryption key.
sidebar_position: 3
---

# Self-Host Operations

This page covers updates, source builds, the MongoDB major upgrade, backup and restore, and encryption-key rotation for a Compose install.

## Prerequisites

- A running stack from the [quickstart](./index.md).
- Python 3 for `scripts/selfhost_backup.py`. The script uses only the Python standard library.
- Your usual Compose override files and profiles. Add them to every command on this page.

## Updates and source builds

If your MongoDB is still on 7.0 (installs from before the 8.0 pin), pin `MONGO_IMAGE` to 7.0 before this update and follow [Upgrading MongoDB](#upgrading-mongodb) afterwards. Back up first. Record the checkout revision and the deployed image digests or immutable tags, then update the checkout and compare `.env.selfhost` with the new template. For the published-app path, pull the images and rebuild the source-built services from the matching checkout.

```bash
docker compose -f compose.selfhost.yaml --env-file .env.selfhost pull app validate-secrets subscriber-fanout
docker compose -f compose.selfhost.yaml --env-file .env.selfhost build ws chatcompletion worker minio createbuckets
docker compose -f compose.selfhost.yaml --env-file .env.selfhost up -d
```

Rebuild `agentexecutor` and `render-worker` too if you use those profiles. For a fully local app build, set `B4M_IMAGE` in `.env.selfhost` to a local tag of your choice, such as `bike4mind-selfhost:local`, then run:

```bash
docker compose -f compose.selfhost.yaml --env-file .env.selfhost build
docker compose -f compose.selfhost.yaml --env-file .env.selfhost up -d
```

A local app build needs about 12-16 GB of Docker memory. The published image is the supported path.

Keep your Compose project, override files, profiles, and env file consistent for all lifecycle commands. Use `up -d` after editing environment values so Compose can recreate the affected containers. For a rollback, restore the prior checkout and image references, then rebuild the matching supporting services. Check MongoDB and MinIO data compatibility before downgrading. See the [MinIO build notes](https://github.com/bike4mind/bike4mind/blob/main/selfhost/minio/README.md) for the storage image pins.

## Upgrading MongoDB

The bundled MongoDB is pinned to 8.0 (`mongo:8.0.38`). Installs from earlier releases run 7.0. MongoDB upgrades one major version at a time, and MongoDB Community does not support a binary downgrade, so the only way back is a backup taken before the upgrade. `scripts/selfhost_backup.py` guards each step. See MongoDB's [upgrade procedure](https://www.mongodb.com/docs/manual/release-notes/8.0-upgrade-replica-set/) and [downgrade notes](https://www.mongodb.com/docs/manual/release-notes/8.0-downgrade/).

Before you start, check the Docker host: MongoDB 8.0 recommends transparent huge pages enabled (the reverse of 7.0), except on PPC64LE and s390x, where they stay disabled. Change this setting on the host. On Linux kernel 6.19 through 7.0.13, MongoDB 8.0 crashes or exits during startup (the pinned 8.0.38 exits during startup), so upgrade the host to kernel 7.0.14 or later first. On distributions whose kernel release string differs from the upstream one, such as Ubuntu's `7.0.0-XX-generic`, MongoDB also needs 8.0.37 or later, which the pinned 8.0.38 satisfies. See the MongoDB [production notes](https://www.mongodb.com/docs/manual/administration/production-notes/).

1. **Stay on 7.0 while updating.** Add `MONGO_IMAGE=mongo:7.0.48@sha256:41e8195b2791692695e1dc9bd21cd51d0a3af05fff8ace9304a5c1acf94f1ae1` to `.env.selfhost`, then follow [Updates and source builds](#updates-and-source-builds).
2. **Stop writers and back up.** The backup is your rollback point, so stop the stack and start only the storage services before taking it. Anything written after the backup is lost on rollback.

   ```bash
   docker compose -f compose.selfhost.yaml --env-file .env.selfhost stop
   docker compose -f compose.selfhost.yaml --env-file .env.selfhost up -d --wait mongo minio
   python3 scripts/selfhost_backup.py -f compose.selfhost.yaml --env-file .env.selfhost \
     backup --dest /srv/backups/b4m-20260101T000000Z
   ```

   The manifest records the MongoDB version and `featureCompatibilityVersion`.
3. **Run the preflight.** It is read-only. It verifies the backup's MongoDB archive checksum and per-bucket object counts, checks that its bucket set matches your configuration, and fails unless the running server is 7.0 with `featureCompatibilityVersion` "7.0" and the backup was taken on a 7.0 server less than 24 hours ago (`--max-backup-age-hours` changes the limit). Pass the backup you just took: the manifest does not identify the project it came from.

   ```bash
   python3 scripts/selfhost_backup.py -f compose.selfhost.yaml --env-file .env.selfhost \
     upgrade-preflight --from /srv/backups/b4m-20260101T000000Z
   ```

4. **Swap the image.** Remove `MONGO_IMAGE` from `.env.selfhost`, start the new binary on the same volume, then the rest of the stack:

   ```bash
   docker compose -f compose.selfhost.yaml --env-file .env.selfhost up -d --wait mongo
   docker compose -f compose.selfhost.yaml --env-file .env.selfhost up -d
   ```

   Data stays at `featureCompatibilityVersion` "7.0", so the 8.0 features that are incompatible with 7.0 stay off. Sign in and check your data.
5. **Burn in.** MongoDB recommends running without the incompatible features for a burn-in period. The next step enforces at least 24 hours of `mongod` uptime by default. The backup from step 2 is your rollback.
6. **Raise `featureCompatibilityVersion`.** This turns on the 8.0 features that are incompatible with 7.0. The command refuses until `mongod` has run for 24 hours (`--burn-in-hours` changes this; the clock restarts with `mongod`), and asks for `--yes`:

   ```bash
   python3 scripts/selfhost_backup.py -f compose.selfhost.yaml --env-file .env.selfhost set-fcv --target 8.0 --yes
   ```

Take a new backup after the upgrade. The earlier one stays your 7.0 rollback point.

### Rolling back

Rolling back means restoring the step 2 backup into a fresh 7.0 project. Data written since that backup is lost. Stop the upgraded project first (`stop` keeps its volumes and frees the host ports the new project needs), and keep its volumes until the restored project checks out.

```bash
docker compose -f compose.selfhost.yaml --env-file .env.selfhost stop
MONGO_IMAGE=mongo:7.0.48@sha256:41e8195b2791692695e1dc9bd21cd51d0a3af05fff8ace9304a5c1acf94f1ae1 python3 scripts/selfhost_backup.py -f compose.selfhost.yaml --env-file .env.selfhost \
  -p b4m-rollback restore --from /srv/backups/b4m-20260101T000000Z
```

Then keep `MONGO_IMAGE` pinned to 7.0 in `.env.selfhost` and pass `-p b4m-rollback` to every later command, starting with `up -d`. `restore` refuses a backup from a newer MongoDB major than the target (for example an 8.0 backup into 7.0), since the older binary cannot read it. `--allow-newer-backup` overrides this check, which is unsupported. `restore` also refuses a backup from an older major when the target's `featureCompatibilityVersion` differs too (for example a 7.0 backup into a fresh 8.0 target), because MongoDB supports a `mongorestore` only into a deployment with the same major version or the same `featureCompatibilityVersion` as the source. `--allow-version-mismatch` overrides either refusal, which is unsupported. Backups from before version tracking carry no version and are treated as 7.0, so they are refused into a target that differs in both major and `featureCompatibilityVersion`; into a 7.0 target they restore with a warning.

## Backup and restore

From the repository root, back up the bundled MongoDB and MinIO. Include your usual Compose overrides and profiles before `backup`.

```bash
python3 scripts/selfhost_backup.py -f compose.selfhost.yaml --env-file .env.selfhost \
  backup --dest /srv/backups/b4m-$(date -u +%Y%m%dT%H%M%SZ)
```

The backup contains a point-in-time MongoDB dump, taken first, and then a copy of the object bytes in the seven MinIO buckets named by `APP_FILES_BUCKET`, `EMAIL_INGESTION_BUCKET`, `FAB_FILE_BUCKET`, `GENERATED_IMAGES_BUCKET`, `HISTORY_IMPORT_BUCKET`, `PUBLISHED_ARTIFACTS_BUCKET`, and `SLACK_EXPORT_BUCKET`. The bucket list is fixed, and the tool stops before backing up if any of the seven names is empty. Files uploaded while the backup runs can appear in the object copy without a matching database record. For a consistent copy, stop the stack and start only `mongo` and `minio`, as in step 2 of [Upgrading MongoDB](#upgrading-mongodb). The destination must be a new or empty directory. If a backup fails partway, the tool leaves an incomplete directory; delete it and run the backup again. `backup` calls `os.getuid()`, which Python provides only on Unix, so run backups on Linux, macOS, or WSL, not in native Windows Python. Protect it as database contents and encrypt off-host copies. Store the original `.env.selfhost` and encryption keys separately. Queue state and the model and index volumes are not part of this backup. The tool refuses an external MongoDB or S3 endpoint: back those up with your provider's tooling. With authenticated MongoDB, the tool uses the credentials in `MONGODB_URI` to dump and restore the whole instance. Restore replays the oplog, which MongoDB requires a role with `anyAction` on `anyResource` for (see [mongorestore required access](https://www.mongodb.com/docs/database-tools/mongorestore/mongorestore-behavior-access-usage/)).

Restore into a fresh Compose project, using the same override files and profiles in both commands. Use the original environment, keys, and bucket names. The target MongoDB replica set and authentication must match your configuration. `restore` refuses a target that already has data unless you pass `--yes`. With `--yes`, the tool drops every non-system database before it runs `mongorestore`, and removes bucket objects that are not in the backup. If the restore then fails, those databases stay empty or partial, so keep the backup directory and your original volumes until a restore succeeds. After the objects are copied, restore compares per-bucket object counts with the manifest and exits with an error if they differ. For a restore alongside the original stack, use a separate env file with distinct host ports and matching browser-facing URLs.

```bash
python3 scripts/selfhost_backup.py -f compose.selfhost.yaml --env-file .env.selfhost \
  -p b4m-restored restore --from /srv/backups/b4m-20260101T000000Z

docker compose -f compose.selfhost.yaml --env-file .env.selfhost -p b4m-restored up -d
```

Start the app after the restore succeeds. Sign in and open a restored notebook and file to check your backup. The [disposable restore drill](https://github.com/bike4mind/bike4mind/blob/main/scripts/verify-compose-backup-restore.py) tests the tool itself. See the [script options](https://github.com/bike4mind/bike4mind/blob/main/scripts/selfhost_backup.py) for details.

### Queue storage and container replacement

`down` keeps named volumes. Never run `down -v` or prune volumes on a stack whose data you want to keep: `down -v` deletes every named volume of the project, including `mongo-data` (your database) and `minio-data` (your files), and only a backup brings them back. ElasticMQ persists queue state in the `sqs-data` volume, so pending messages survive a container replacement. The [queue durability drill](https://github.com/bike4mind/bike4mind/blob/main/scripts/verify-compose-queue-durability.py) tests broker replacement with disposable data.

## Rotating the encryption key

Follow the [Compose key rotation procedure](https://github.com/bike4mind/bike4mind/blob/main/docs/security/credential-storage.md#rotate-the-compose-encryption-key) before changing `SECRET_ENCRYPTION_KEY`. Keep the previous key in `SECRET_ENCRYPTION_KEY_PREVIOUS` until the re-encryption check passes, and retain it for backups taken before the rotation. `SECRET_ENCRYPTION_KEY_PREVIOUS` must be empty, `not-configured`, or 64 hex characters; anything else blocks startup.

When `HMAC_SIGNING_SECRET` is empty, signed links and hashed identifiers are derived from `SECRET_ENCRYPTION_KEY`, so rotating it changes them too. `HMAC_SIGNING_SECRET_PREVIOUS` is read only while `HMAC_SIGNING_SECRET` is set: to keep existing signed links and identifiers valid, set `HMAC_SIGNING_SECRET_PREVIOUS` to the outgoing key and `HMAC_SIGNING_SECRET` to a new value from `openssl rand -hex 32` in the same change, as the rotation procedure describes.

If your install previously stored credentials in plaintext, use the [legacy backfill procedure](https://github.com/bike4mind/bike4mind/blob/main/docs/security/credential-storage.md#backfill-plaintext-credentials-on-compose). A throwaway evaluation install can set `B4M_ALLOW_PLAINTEXT_SECRETS=true` and leave the template `SECRET_ENCRYPTION_KEY` value in place. Stored secrets then stay in plaintext, so never use it for real data. The opt-out applies only to the `SECRET_ENCRYPTION_KEY` check: an empty `SECRET_ENCRYPTION_KEY` still stops the stack, and `SECRET_ENCRYPTION_KEY_PREVIOUS` must still pass its check.

## Next steps

- [Security and remote access](./security.md) - harden the stack before remote users reach it.
- [Troubleshooting](./troubleshooting.md) - diagnose a stack that does not come back after an update.
- [Configuration reference](./configuration.md) - review settings that changed in the new template.
