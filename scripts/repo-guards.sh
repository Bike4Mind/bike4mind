#!/usr/bin/env bash
# The checks of ci.yml's `repo-guards` job, shared with `pnpm verify` and the pre-push hook
# (scripts/verify-affected.mjs). Needs only bash, git, node and python3: no `pnpm install`.
#
#   bash scripts/repo-guards.sh [--base <rev>] [--head <rev>]
#
#   --base  what the changed-lines checks diff against. Empty scans every tracked file, as in
#           scripts/resolve-guard-base.sh. Default: git merge-base HEAD origin/main.
#   --head  the change tip for the migration-id check. Empty skips that check, as CI does outside
#           pull_request. Default: HEAD.
#
# Runs every check even after one fails, then repeats each failure's output and exits 1.
# actionlint stays a CI step: a local version other than CI's pinned one would fail pushes on
# workflows the change never touched.
set -o pipefail

usage() {
  echo "usage: repo-guards.sh [--base <rev>] [--head <rev>]" >&2
  exit 2
}

cd "$(dirname "${BASH_SOURCE[0]}")/.." || exit 1

base=
base_set=
head=HEAD
while [ $# -gt 0 ]; do
  case "$1" in
    --base) [ $# -ge 2 ] || usage; base=$2; base_set=1; shift 2 ;;
    --base=*) base=${1#--base=}; base_set=1; shift ;;
    --head) [ $# -ge 2 ] || usage; head=$2; shift 2 ;;
    --head=*) head=${1#--head=}; shift ;;
    *) usage ;;
  esac
done

if [ -z "$base_set" ] && ! base=$(git merge-base HEAD origin/main 2>/dev/null); then
  echo "repo-guards: no merge-base with origin/main; scanning every file and skipping the migration-id check." >&2
  base=
  head=
fi

gha=
[ "${GITHUB_ACTIONS:-}" = true ] && gha=1

logs=$(mktemp -d) || exit 1
trap 'rm -rf "$logs"' EXIT

failed=()
count=0

# check <label> <command...>
check() {
  local label=$1
  shift
  count=$((count + 1))
  local log="$logs/$count.log"
  local start=$SECONDS
  "$@" >"$log" 2>&1
  local status=$?
  local took=$((SECONDS - start))
  if [ -n "$gha" ]; then
    echo "::group::$label (${took}s)"
    cat "$log"
    echo "::endgroup::"
  fi
  if [ "$status" -eq 0 ]; then
    printf 'ok    %4ss  %s\n' "$took" "$label"
  else
    printf 'FAIL  %4ss  %s\n' "$took" "$label"
    [ -n "$gha" ] && echo "::error title=Repo Guards / $label::$* exited $status"
    failed+=("$count|$label|$*")
  fi
}

skip() {
  printf 'skip         %s (%s)\n' "$1" "$2"
}

check no-baseapi bash scripts/check-no-baseapi.sh
check contract-gate bash scripts/check-contract-gate.sh
check provider-call-inventory node scripts/check-provider-call-inventory.mjs
check user-lookup-projection node scripts/check-user-lookup-projection.mjs
check no-overlay-literals bash scripts/check-no-overlay-literals.sh
# Mirrors the husky pre-commit guard so a `--no-verify` bypass is still caught.
check no-control-bytes bash scripts/check-no-control-bytes.sh --changed "$base"
# Added lines only, so the em-dashes already on main do not gate anything.
check no-smart-punctuation bash scripts/check-no-smart-punctuation.sh --changed "$base"
# Linux cannot see a casing collision in the checkout, so this checks the tracked paths directly.
check no-case-collisions bash scripts/check-no-case-collisions.sh
if [ -n "$head" ]; then
  check migration-ids node scripts/check-migration-ids.mjs --base "$base" --head "$head"
else
  skip migration-ids 'no --head'
fi
check deploy-contract python3 scripts/check-deploy-contract.py
check no-run-interpolation python3 scripts/check-no-run-interpolation.py
# ComposeIntegrationTests self-skip with a visible reason when docker is unavailable.
check selfhost-preflight-tests env B4M_PREFLIGHT_COMPOSE_TESTS=1 \
  python3 -m unittest discover -v -s scripts -p 'test_selfhost_production_preflight.py'
check selfhost-backup-tests python3 -m unittest discover -v -s scripts -p 'test_selfhost_backup.py'
check selfhost-chunk-pipeline-tests python3 -m unittest discover -v -s scripts -p 'test_verify_selfhost_chunk_pipeline.py'
check native-openapi-drift-tests python3 -m unittest discover -v -s scripts -p 'test_check_native_openapi_drift.py'
check playwright-install-tests python3 -m unittest discover -v -s scripts -p 'test_install_playwright_chromium.py'
# CI sets DENY_ACCOUNT_IDS and DENY_BRAND_DOMAINS; unset, those two categories are skipped.
check no-account-ids bash scripts/check-no-account-ids.sh
if [ -f scripts/check-export-ignore.sh ]; then
  check export-ignore bash scripts/check-export-ignore.sh
else
  skip export-ignore 'check-export-ignore.sh absent in a post-cut snapshot'
fi

if [ ${#failed[@]} -eq 0 ]; then
  echo "repo-guards: all checks passed."
  exit 0
fi

# The groups above already carried any workflow commands; this repeat must not annotate twice.
token="repo-guards-$$-$RANDOM"
[ -n "$gha" ] && echo "::stop-commands::$token"
for entry in "${failed[@]}"; do
  index=${entry%%|*}
  rest=${entry#*|}
  echo
  echo "=== FAILED: ${rest%%|*} (${rest#*|})"
  cat "$logs/$index.log"
done
[ -n "$gha" ] && echo "::$token::"
echo
echo "repo-guards: ${#failed[@]} check(s) failed."
exit 1
